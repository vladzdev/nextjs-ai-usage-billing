import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { Pool } from 'pg';

const here = dirname(fileURLToPath(import.meta.url));
const connectionString = process.env.DATABASE_URL ??
  'postgresql://billing:billing@127.0.0.1:55432/billing_test';
const pool = new Pool({ connectionString, max: 8, connectionTimeoutMillis: 5_000 });
const PERIOD_START = '2026-12-01T00:00:00.000Z';
const PERIOD_END = '2027-01-01T00:00:00.000Z';
const USER_ID = '00000000-0000-4000-8000-000000000001';

async function resetSchema() {
  await pool.query(`
    DROP TABLE IF EXISTS ai_credit_ledger, ai_usage_events, ai_generation_attempts,
      ai_generation_requests, ai_usage_periods, ai_billing_accounts CASCADE
  `);
  const sql = await readFile(join(here, '..', 'db', 'schema.sql'), 'utf8');
  await pool.query(sql);
}

async function assertPostgres19() {
  const { rows } = await pool.query(`
    SELECT current_setting('server_version_num')::integer AS version_num,
           current_setting('server_version') AS version
  `);
  assert.ok(rows[0].version_num >= 190000 && rows[0].version_num < 200000,
    `Expected PostgreSQL 19.x, got ${rows[0].version}`);
  return rows[0].version;
}

async function createOrganization(orgId, {
  balance = 0n,
  creditLimit = 1_000n,
  tokenLimit = 100_000n,
  requestLimit = 10,
} = {}) {
  await pool.query(`
    INSERT INTO ai_billing_accounts
      (organization_id, balance_microcredits, reserved_microcredits)
    VALUES ($1, $2, 0)
  `, [orgId, balance.toString()]);
  await pool.query(`
    INSERT INTO ai_usage_periods (
      organization_id, period_starts_at, period_ends_at,
      credit_limit_microcredits, used_microcredits, reserved_microcredits,
      token_limit, used_tokens, reserved_tokens,
      request_limit, requests_used, requests_reserved
    ) VALUES ($1, $2, $3, $4, 0, 0, $5, 0, 0, $6, 0, 0)
  `, [orgId, PERIOD_START, PERIOD_END, creditLimit?.toString() ?? null,
      tokenLimit?.toString() ?? null, requestLimit]);
}

async function createRequest(client, orgId, key, amount, tokens, status = 'reserved') {
  const { rows } = await client.query(`
    INSERT INTO ai_generation_requests (
      organization_id, user_id, idempotency_key, request_hash, status,
      provider_id, model_id, pricing_version, pricing_snapshot,
      period_starts_at, reserved_microcredits, reserved_tokens
    ) VALUES (
      $1, $2, $3, $4, $5, 'test-provider', 'test-model',
      'test-price-v1', '{}'::jsonb, $6, $7, $8
    ) RETURNING id
  `, [orgId, USER_ID, key, `hash:${key}`, status, PERIOD_START,
      amount.toString(), tokens.toString()]);
  return rows[0].id;
}

async function reserveOnClient(client, orgId, key, amount, tokens) {
  await client.query('BEGIN');
  try {
    const requestId = await createRequest(client, orgId, key, amount, tokens);
    const account = await client.query(`
      UPDATE ai_billing_accounts
      SET reserved_microcredits = reserved_microcredits + $2
      WHERE organization_id = $1
        AND billing_hold = false
        AND balance_microcredits - reserved_microcredits >= $2
      RETURNING organization_id
    `, [orgId, amount.toString()]);
    if (account.rowCount !== 1) {
      await client.query('ROLLBACK');
      return { kind: 'denied', requestId: null };
    }

    const period = await client.query(`
      UPDATE ai_usage_periods
      SET reserved_microcredits = reserved_microcredits + $3,
          reserved_tokens = reserved_tokens + $4,
          requests_reserved = requests_reserved + 1
      WHERE organization_id = $1
        AND period_starts_at = $2
        AND (credit_limit_microcredits IS NULL OR
          used_microcredits + reserved_microcredits + $3 <= credit_limit_microcredits)
        AND (token_limit IS NULL OR used_tokens + reserved_tokens + $4 <= token_limit)
        AND (request_limit IS NULL OR requests_used + requests_reserved + 1 <= request_limit)
      RETURNING organization_id
    `, [orgId, PERIOD_START, amount.toString(), tokens.toString()]);
    if (period.rowCount !== 1) {
      await client.query('ROLLBACK');
      return { kind: 'denied', requestId: null };
    }

    await client.query(`
      UPDATE ai_generation_requests SET status = 'running', updated_at = now()
      WHERE id = $1 AND status = 'reserved'
    `, [requestId]);
    await client.query('COMMIT');
    return { kind: 'reserved', requestId };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  }
}

async function reserveIdempotentlyOnClient(client, orgId, key, requestHash, amount, tokens) {
  await client.query('BEGIN');
  try {
    const inserted = await client.query(`
      INSERT INTO ai_generation_requests (
        organization_id, user_id, idempotency_key, request_hash, status,
        provider_id, model_id, pricing_version, pricing_snapshot,
        period_starts_at, reserved_microcredits, reserved_tokens
      ) VALUES ($1, $2, $3, $4, 'reserved', 'test-provider', 'test-model',
        'test-price-v1', '{}'::jsonb, $5, $6, $7)
      ON CONFLICT (organization_id, user_id, idempotency_key) DO NOTHING
      RETURNING id
    `, [orgId, USER_ID, key, requestHash, PERIOD_START, amount.toString(), tokens.toString()]);

    if (inserted.rowCount === 0) {
      const existing = await client.query(`
        SELECT id, request_hash, status FROM ai_generation_requests
        WHERE organization_id = $1 AND user_id = $2 AND idempotency_key = $3
      `, [orgId, USER_ID, key]);
      assert.equal(existing.rowCount, 1);
      await client.query('COMMIT');
      if (existing.rows[0].request_hash !== requestHash) return { kind: 'conflict' };
      return { kind: 'replay', requestId: existing.rows[0].id, status: existing.rows[0].status };
    }

    const requestId = inserted.rows[0].id;
    const account = await client.query(`
      UPDATE ai_billing_accounts
      SET reserved_microcredits = reserved_microcredits + $2
      WHERE organization_id = $1
        AND billing_hold = false
        AND balance_microcredits - reserved_microcredits >= $2
      RETURNING organization_id
    `, [orgId, amount.toString()]);
    if (account.rowCount !== 1) throw new Error('wallet reservation denied');

    const period = await client.query(`
      UPDATE ai_usage_periods
      SET reserved_microcredits = reserved_microcredits + $3,
          reserved_tokens = reserved_tokens + $4,
          requests_reserved = requests_reserved + 1
      WHERE organization_id = $1 AND period_starts_at = $2
        AND (credit_limit_microcredits IS NULL OR
          used_microcredits + reserved_microcredits + $3 <= credit_limit_microcredits)
        AND (token_limit IS NULL OR used_tokens + reserved_tokens + $4 <= token_limit)
        AND (request_limit IS NULL OR requests_used + requests_reserved + 1 <= request_limit)
      RETURNING organization_id
    `, [orgId, PERIOD_START, amount.toString(), tokens.toString()]);
    if (period.rowCount !== 1) throw new Error('period quota denied');

    await client.query(`UPDATE ai_generation_requests
      SET status = 'running', updated_at = now() WHERE id = $1 AND status = 'reserved'`, [requestId]);
    await client.query('COMMIT');
    return { kind: 'reserved', requestId };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  }
}

async function testIdempotencyUnderConcurrency() {
  const org = '00000000-0000-4000-8000-000000000606';
  await createOrganization(org, { balance: 100n, creditLimit: 100n, tokenLimit: 10_000n, requestLimit: 10 });
  const first = await pool.connect();
  const second = await pool.connect();
  try {
    const results = await Promise.all([
      reserveIdempotentlyOnClient(first, org, 'same-logical-operation', 'payload-hash-v1', 80n, 5_000n),
      reserveIdempotentlyOnClient(second, org, 'same-logical-operation', 'payload-hash-v1', 80n, 5_000n),
    ]);
    assert.equal(results.filter((result) => result.kind === 'reserved').length, 1);
    assert.equal(results.filter((result) => result.kind === 'replay').length, 1);
    assert.equal(results[0].requestId, results[1].requestId);

    const mismatch = await reserveIdempotentlyOnClient(first, org,
      'same-logical-operation', 'different-payload-hash', 80n, 5_000n);
    assert.equal(mismatch.kind, 'conflict');

    const { rows } = await pool.query(`
      SELECT a.reserved_microcredits, p.reserved_microcredits AS period_reserved,
        p.reserved_tokens, p.requests_reserved,
        (SELECT count(*) FROM ai_generation_requests WHERE organization_id = $1) AS request_rows
      FROM ai_billing_accounts a JOIN ai_usage_periods p USING (organization_id)
      WHERE a.organization_id = $1 AND p.period_starts_at = $2
    `, [org, PERIOD_START]);
    assert.deepEqual(rows[0], {
      reserved_microcredits: '80', period_reserved: '80', reserved_tokens: '5000',
      requests_reserved: 1, request_rows: '1',
    });
  } finally {
    first.release();
    second.release();
  }
}

async function waitUntilBlocked(pid, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { rows } = await pool.query(
      'SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1', [pid]);
    if (rows[0]?.wait_event_type === 'Lock') return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

async function testConcurrentReservation() {
  const org = '00000000-0000-4000-8000-000000000101';
  await createOrganization(org, { balance: 100n, creditLimit: 100n, tokenLimit: 10_000n, requestLimit: 10 });
  const first = await pool.connect();
  const second = await pool.connect();
  try {
    await first.query('BEGIN');
    const firstId = await createRequest(first, org, 'reserve-a', 80n, 5_000n);
    const firstWallet = await first.query(`
      UPDATE ai_billing_accounts
      SET reserved_microcredits = reserved_microcredits + 80
      WHERE organization_id = $1 AND billing_hold = false
        AND balance_microcredits - reserved_microcredits >= 80
      RETURNING organization_id
    `, [org]);
    assert.equal(firstWallet.rowCount, 1);

    await second.query('BEGIN');
    const secondId = await createRequest(second, org, 'reserve-b', 80n, 5_000n);
    const { rows: pidRows } = await second.query('SELECT pg_backend_pid() AS pid');
    const blockedUpdate = second.query(`
      UPDATE ai_billing_accounts
      SET reserved_microcredits = reserved_microcredits + 80
      WHERE organization_id = $1 AND billing_hold = false
        AND balance_microcredits - reserved_microcredits >= 80
      RETURNING organization_id
    `, [org]);

    const observedLockWait = await waitUntilBlocked(pidRows[0].pid);
    assert.equal(observedLockWait, true, 'second independent session must wait on the locked account row');

    await first.query(`
      UPDATE ai_usage_periods
      SET reserved_microcredits = 80, reserved_tokens = 5_000, requests_reserved = 1
      WHERE organization_id = $1 AND period_starts_at = $2
    `, [org, PERIOD_START]);
    await first.query(`UPDATE ai_generation_requests SET status = 'running' WHERE id = $1`, [firstId]);
    await first.query('COMMIT');

    const secondWallet = await blockedUpdate;
    assert.equal(secondWallet.rowCount, 0, 'second reservation must fail after first commit');
    await second.query('ROLLBACK');
    assert.ok(secondId);

    const { rows } = await pool.query(`
      SELECT a.balance_microcredits, a.reserved_microcredits,
             p.reserved_microcredits AS period_reserved,
             p.reserved_tokens, p.requests_reserved,
             (SELECT count(*) FROM ai_generation_requests r
               WHERE r.organization_id = a.organization_id) AS request_rows
      FROM ai_billing_accounts a
      JOIN ai_usage_periods p USING (organization_id)
      WHERE a.organization_id = $1
    `, [org]);
    assert.deepEqual(rows[0], {
      balance_microcredits: '100', reserved_microcredits: '80',
      period_reserved: '80', reserved_tokens: '5000', requests_reserved: 1,
      request_rows: '1',
    });
  } finally {
    first.release();
    second.release();
  }
}

async function settleOnClient(client, requestId, orgId, {
  chargedMicrocredits = 45n,
  actualTokens = 2_000n,
} = {}) {
  await client.query('BEGIN');
  try {
    const { rows } = await client.query(`
      SELECT id, organization_id, period_starts_at,
             reserved_microcredits, reserved_tokens, status
      FROM ai_generation_requests WHERE id = $1 AND organization_id = $2 FOR UPDATE
    `, [requestId, orgId]);
    assert.equal(rows.length, 1, 'request must belong to the organization being settled');
    const request = rows[0];
    if (['succeeded', 'failed_billed'].includes(request.status)) {
      await client.query('COMMIT');
      return { kind: 'already_settled' };
    }
    assert.ok(['running', 'settlement_pending'].includes(request.status));

    const account = await client.query(`
      UPDATE ai_billing_accounts
      SET balance_microcredits = balance_microcredits - $2,
          reserved_microcredits = reserved_microcredits - $3,
          billing_hold = billing_hold OR ($2::bigint > $3::bigint OR $4::bigint > $5::bigint OR balance_microcredits - $2::bigint < reserved_microcredits - $3::bigint),
          billing_hold_reason = CASE
            WHEN billing_hold THEN billing_hold_reason
            WHEN $2::bigint > $3::bigint THEN 'credit_reservation_overrun'
            WHEN $4::bigint > $5::bigint THEN 'token_reservation_overrun'
            WHEN balance_microcredits - $2::bigint < reserved_microcredits - $3::bigint THEN 'outstanding_reservations_underfunded'
            ELSE NULL
          END,
          updated_at = now()
      WHERE organization_id = $1 AND reserved_microcredits >= $3
      RETURNING organization_id, billing_hold, billing_hold_reason
    `, [orgId, chargedMicrocredits.toString(), request.reserved_microcredits,
      actualTokens.toString(), request.reserved_tokens]);
    assert.equal(account.rowCount, 1);

    const period = await client.query(`
      UPDATE ai_usage_periods
      SET used_microcredits = used_microcredits + $3,
          reserved_microcredits = reserved_microcredits - $4,
          used_tokens = used_tokens + $5,
          reserved_tokens = reserved_tokens - $6,
          requests_used = requests_used + 1,
          requests_reserved = requests_reserved - 1
      WHERE organization_id = $1 AND period_starts_at = $2
        AND reserved_microcredits >= $4 AND reserved_tokens >= $6
        AND requests_reserved >= 1
      RETURNING organization_id
    `, [orgId, request.period_starts_at, chargedMicrocredits.toString(),
      request.reserved_microcredits, actualTokens.toString(), request.reserved_tokens]);
    assert.equal(period.rowCount, 1);

    await client.query(`
      INSERT INTO ai_generation_attempts (
        request_id, organization_id, attempt_number, provider_id, model_id, pricing_version,
        pricing_snapshot, reserved_microcredits, reserved_tokens, status, usage,
        customer_charge_microcredits, provider_cost_microusd
      ) VALUES ($1, $2, 1, 'test-provider', 'test-model', 'test-price-v1', '{}'::jsonb,
        $3, $4, 'completed', $5::jsonb, $6, 12)
    `, [requestId, orgId, request.reserved_microcredits, request.reserved_tokens,
      JSON.stringify({
        uncachedInputTokens: Number(actualTokens),
        cachedInputTokens: 0,
        cacheWriteInputTokens: 0,
        outputTokens: 0,
        rawProviderUsage: { test: true },
      }), chargedMicrocredits.toString()]);
    await client.query(`
      INSERT INTO ai_usage_events (
        request_id, organization_id, attempt_number, provider_id, model_id, pricing_version, pricing_snapshot,
        uncached_input_tokens, cached_input_tokens, cache_write_input_tokens,
        output_tokens, customer_charge_microcredits, provider_cost_microusd,
        raw_provider_usage
      ) VALUES ($1, $2, 1, 'test-provider', 'test-model', 'test-price-v1', '{}'::jsonb,
        $3, 0, 0, 0, $4, 12, '{"test":true}'::jsonb)
    `, [requestId, orgId, actualTokens.toString(), chargedMicrocredits.toString()]);
    await client.query(`
      INSERT INTO ai_credit_ledger (
        organization_id, request_id, event_key, kind, amount_microcredits
      ) VALUES ($1, $2, $3, 'usage', $4)
    `, [orgId, requestId, `request:${requestId}:usage:v1`, (-chargedMicrocredits).toString()]);
    const final = await client.query(`
      UPDATE ai_generation_requests SET status = 'succeeded',
        charged_microcredits = $2, updated_at = now()
      WHERE id = $1 AND status IN ('running', 'settlement_pending')
      RETURNING id
    `, [requestId, chargedMicrocredits.toString()]);
    assert.equal(final.rowCount, 1);
    await client.query('COMMIT');
    return { kind: 'settled' };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  }
}


async function releaseOnClient(client, requestId, orgId, evidence) {
  if (evidence?.classification !== 'not_dispatched' ||
      !['pre_dispatch_adapter', 'provider_status_api'].includes(evidence.source)) {
    throw new Error('authoritative non-dispatch evidence is required');
  }
  if (evidence.source === 'provider_status_api' &&
      (!evidence.reference || evidence.providerStatus !== 'not_executed')) {
    throw new Error('provider status must explicitly confirm non-execution and include its reference');
  }

  await client.query('BEGIN');
  try {
    const { rows } = await client.query(`
      SELECT id, organization_id, period_starts_at,
             reserved_microcredits, reserved_tokens, status
      FROM ai_generation_requests WHERE id = $1 AND organization_id = $2 FOR UPDATE
    `, [requestId, orgId]);
    assert.equal(rows.length, 1, 'request must belong to the organization releasing it');
    const request = rows[0];
    if (request.status === 'failed') {
      await client.query('COMMIT');
      return { kind: 'already_released' };
    }
    assert.ok(['running', 'unknown'].includes(request.status));
    if (request.status === 'unknown') {
      assert.equal(evidence.source, 'provider_status_api',
        'an unknown outcome can only be released after provider-side reconciliation');
    }

    const account = await client.query(`
      UPDATE ai_billing_accounts
      SET reserved_microcredits = reserved_microcredits - $2,
          updated_at = now()
      WHERE organization_id = $1 AND reserved_microcredits >= $2
      RETURNING organization_id
    `, [orgId, request.reserved_microcredits]);
    assert.equal(account.rowCount, 1);

    const period = await client.query(`
      UPDATE ai_usage_periods
      SET reserved_microcredits = reserved_microcredits - $3,
          reserved_tokens = reserved_tokens - $4,
          requests_reserved = requests_reserved - 1
      WHERE organization_id = $1 AND period_starts_at = $2
        AND reserved_microcredits >= $3 AND reserved_tokens >= $4        AND requests_reserved >= 1
      RETURNING organization_id
    `, [orgId, request.period_starts_at,
      request.reserved_microcredits, request.reserved_tokens]);
    assert.equal(period.rowCount, 1);

    const final = await client.query(`
      UPDATE ai_generation_requests
      SET status = 'failed', error_code = 'provider_not_dispatched',
          provider_outcome_evidence = $2::jsonb, updated_at = now()
      WHERE id = $1 AND status IN ('running', 'unknown')
      RETURNING id
    `, [requestId, JSON.stringify(evidence)]);
    assert.equal(final.rowCount, 1);
    await client.query('COMMIT');
    return { kind: 'released' };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  }
}

async function testReleaseIsAtomicAndIdempotent() {
  const org = '00000000-0000-4000-8000-000000000505';
  await createOrganization(org, { balance: 500n, creditLimit: 500n, tokenLimit: 10_000n, requestLimit: 10 });
  const setup = await pool.connect();
  let requestId;
  try {
    await setup.query('BEGIN');
    requestId = await createRequest(setup, org, 'release-once', 80n, 5_000n, 'running');
    await setup.query(`UPDATE ai_billing_accounts SET reserved_microcredits = 80 WHERE organization_id = $1`, [org]);
    await setup.query(`UPDATE ai_usage_periods SET reserved_microcredits = 80,
      reserved_tokens = 5_000, requests_reserved = 1
      WHERE organization_id = $1 AND period_starts_at = $2`, [org, PERIOD_START]);
    await setup.query('COMMIT');
  } finally {
    setup.release();
  }

  const first = await pool.connect();
  const second = await pool.connect();
  try {
    const results = await Promise.all([
      releaseOnClient(first, requestId, org, { classification: 'not_dispatched', source: 'pre_dispatch_adapter' }),
      releaseOnClient(second, requestId, org, { classification: 'not_dispatched', source: 'pre_dispatch_adapter' }),
    ]);
    assert.equal(results.filter((result) => result.kind === 'released').length, 1);
    assert.equal(results.filter((result) => result.kind === 'already_released').length, 1);

    const { rows } = await pool.query(`
      SELECT a.balance_microcredits, a.reserved_microcredits,
        p.reserved_microcredits AS period_reserved, p.reserved_tokens,
        p.requests_reserved, r.status, r.provider_outcome_evidence
      FROM ai_billing_accounts a
      JOIN ai_usage_periods p USING (organization_id)
      JOIN ai_generation_requests r USING (organization_id)
      WHERE a.organization_id = $1 AND p.period_starts_at = $2 AND r.id = $3
    `, [org, PERIOD_START, requestId]);
    assert.deepEqual(rows[0], {
      balance_microcredits: '500', reserved_microcredits: '0',
      period_reserved: '0', reserved_tokens: '0', requests_reserved: 0,
      status: 'failed',
      provider_outcome_evidence: { classification: 'not_dispatched', source: 'pre_dispatch_adapter' },
    });
  } finally {
    first.release();
    second.release();
  }
}


async function testUnknownRequestReleaseRequiresProviderProof() {
  const org = '00000000-0000-4000-8000-000000000515';
  await createOrganization(org, { balance: 500n, creditLimit: 500n, tokenLimit: 10_000n, requestLimit: 10 });
  const setup = await pool.connect();
  let requestId;
  try {
    await setup.query('BEGIN');
    requestId = await createRequest(setup, org, 'release-after-reconcile', 80n, 5_000n, 'unknown');
    await setup.query(`UPDATE ai_billing_accounts SET reserved_microcredits = 80 WHERE organization_id = $1`, [org]);
    await setup.query(`UPDATE ai_usage_periods SET reserved_microcredits = 80,
      reserved_tokens = 5_000, requests_reserved = 1
      WHERE organization_id = $1 AND period_starts_at = $2`, [org, PERIOD_START]);
    await setup.query('COMMIT');
  } finally {
    setup.release();
  }

  const client = await pool.connect();
  try {
    await assert.rejects(
      () => releaseOnClient(client, requestId, org,
        { classification: 'not_dispatched', source: 'pre_dispatch_adapter' }),
      /provider-side reconciliation/,
    );
    await assert.rejects(
      () => releaseOnClient(client, requestId, org, {
        classification: 'not_dispatched',
        source: 'provider_status_api',
        reference: 'provider-report-without-status',
      }),
      /explicitly confirm non-execution/,
    );
    const result = await releaseOnClient(client, requestId, org, {
      classification: 'not_dispatched',
      source: 'provider_status_api',
      providerStatus: 'not_executed',
      reference: 'provider-report-verified-not-dispatched',
    });
    assert.equal(result.kind, 'released');
  } finally {
    client.release();
  }

  const { rows } = await pool.query(`
    SELECT a.balance_microcredits, a.reserved_microcredits,
      p.reserved_microcredits AS period_reserved, p.reserved_tokens,
      p.requests_reserved, r.status, r.provider_outcome_evidence
    FROM ai_billing_accounts a
    JOIN ai_usage_periods p USING (organization_id)
    JOIN ai_generation_requests r USING (organization_id)
    WHERE a.organization_id = $1 AND p.period_starts_at = $2 AND r.id = $3
  `, [org, PERIOD_START, requestId]);
  assert.deepEqual(rows[0], {
    balance_microcredits: '500', reserved_microcredits: '0',
    period_reserved: '0', reserved_tokens: '0', requests_reserved: 0,
    status: 'failed', provider_outcome_evidence: {
      classification: 'not_dispatched', source: 'provider_status_api',
      providerStatus: 'not_executed', reference: 'provider-report-verified-not-dispatched',
    },
  });
}

async function testSettlementRace() {
  const org = '00000000-0000-4000-8000-000000000202';
  await createOrganization(org, { balance: 1_000n, creditLimit: 1_000n, tokenLimit: 20_000n, requestLimit: 10 });
  await pool.query(`INSERT INTO ai_usage_periods (
    organization_id, period_starts_at, period_ends_at,
    credit_limit_microcredits, used_microcredits, reserved_microcredits,
    token_limit, used_tokens, reserved_tokens, request_limit, requests_used, requests_reserved
  ) VALUES ($1, '2027-01-01T00:00:00.000Z', '2027-02-01T00:00:00.000Z',
    1_000, 0, 0, 20_000, 0, 0, 10, 0, 0)`, [org]);
  await pool.query(`UPDATE ai_billing_accounts SET reserved_microcredits = 80 WHERE organization_id = $1`, [org]);
  await pool.query(`UPDATE ai_usage_periods SET reserved_microcredits = 80, reserved_tokens = 5_000,
    requests_reserved = 1 WHERE organization_id = $1 AND period_starts_at = $2`, [org, PERIOD_START]);
  const client = await pool.connect();
  let requestId;
  try {
    await client.query('BEGIN');
    requestId = await createRequest(client, org, 'settle-race', 80n, 5_000n, 'running');
    await client.query('COMMIT');
  } finally {
    client.release();
  }

  const first = await pool.connect();
  const second = await pool.connect();
  try {
    await first.query('BEGIN');
    await first.query(`SELECT id FROM ai_generation_requests WHERE id = $1 FOR UPDATE`, [requestId]);
    await second.query('BEGIN');
    const { rows: pidRows } = await second.query('SELECT pg_backend_pid() AS pid');
    const secondLock = second.query(`
      SELECT id, status FROM ai_generation_requests WHERE id = $1 FOR UPDATE
    `, [requestId]);
    assert.equal(await waitUntilBlocked(pidRows[0].pid), true,
      'second settlement worker must wait on the request row');

    // Run the first worker's state transition while it owns the request lock.
    await first.query(`
      UPDATE ai_billing_accounts SET balance_microcredits = balance_microcredits - 45,
        reserved_microcredits = reserved_microcredits - 80,
        billing_hold = billing_hold OR (45 > 80 OR 2_000 > 5_000),
        billing_hold_reason = CASE WHEN billing_hold THEN billing_hold_reason
          WHEN 45 > 80 THEN 'credit_reservation_overrun'
          WHEN 2_000 > 5_000 THEN 'token_reservation_overrun' ELSE NULL END
      WHERE organization_id = $1
    `, [org]);
    await first.query(`
      UPDATE ai_usage_periods SET used_microcredits = used_microcredits + 45,
        reserved_microcredits = reserved_microcredits - 80,
        used_tokens = used_tokens + 2_000, reserved_tokens = reserved_tokens - 5_000,
        requests_used = requests_used + 1, requests_reserved = requests_reserved - 1
      WHERE organization_id = $1 AND period_starts_at = $2
    `, [org, PERIOD_START]);
    await first.query(`
      INSERT INTO ai_generation_attempts (
        request_id, organization_id, attempt_number, provider_id, model_id, pricing_version,
        pricing_snapshot, reserved_microcredits, reserved_tokens, status, usage,
        customer_charge_microcredits, provider_cost_microusd
      ) VALUES ($1, $2, 1, 'test-provider', 'test-model', 'test-price-v1', '{}'::jsonb,
        80, 5_000, 'completed',
        '{"uncachedInputTokens":1500,"cachedInputTokens":0,"cacheWriteInputTokens":0,"outputTokens":500,"rawProviderUsage":{"test":true}}'::jsonb,
        45, 12)
    `, [requestId, org]);
    await first.query(`
      INSERT INTO ai_usage_events (
        request_id, organization_id, attempt_number, provider_id, model_id, pricing_version, pricing_snapshot,
        uncached_input_tokens, cached_input_tokens, cache_write_input_tokens,
        output_tokens, customer_charge_microcredits, provider_cost_microusd,
        raw_provider_usage
      ) VALUES ($1, $2, 1, 'test-provider', 'test-model', 'test-price-v1', '{}'::jsonb, 1_500, 0, 0,
        500, 45, 12, '{"test":true}'::jsonb)
    `, [requestId, org]);
    await first.query(`INSERT INTO ai_credit_ledger (
      organization_id, request_id, event_key, kind, amount_microcredits
    ) VALUES ($1, $2, $3, 'usage', -45)`, [org, requestId, `request:${requestId}:usage:v1`]);
    await first.query(`UPDATE ai_generation_requests SET status = 'succeeded',
      charged_microcredits = 45 WHERE id = $1 AND status = 'running'`, [requestId]);
    await first.query('COMMIT');

    const { rows: secondRows } = await secondLock;
    assert.equal(secondRows[0].status, 'succeeded');
    await second.query('COMMIT');

    const { rows } = await pool.query(`
      SELECT a.balance_microcredits, a.reserved_microcredits,
        p.used_microcredits, p.reserved_microcredits AS period_reserved,
        p.used_tokens, p.reserved_tokens, p.requests_used, p.requests_reserved,
        r.status,
        (SELECT count(*) FROM ai_usage_events WHERE request_id = r.id) AS usage_events,
        (SELECT count(*) FROM ai_credit_ledger WHERE request_id = r.id AND kind = 'usage') AS usage_entries
      FROM ai_billing_accounts a
      JOIN ai_usage_periods p USING (organization_id)
      JOIN ai_generation_requests r USING (organization_id)
      WHERE a.organization_id = $1 AND r.id = $2 AND p.period_starts_at = $3
    `, [org, requestId, PERIOD_START]);
    assert.deepEqual(rows[0], {
      balance_microcredits: '955', reserved_microcredits: '0',
      used_microcredits: '45', period_reserved: '0', used_tokens: '2000',
      reserved_tokens: '0', requests_used: 1, requests_reserved: 0,
      status: 'succeeded', usage_events: '1', usage_entries: '1',
    });
    const { rows: nextPeriodRows } = await pool.query(`
      SELECT used_microcredits, reserved_microcredits, used_tokens, reserved_tokens,
        requests_used, requests_reserved
      FROM ai_usage_periods
      WHERE organization_id = $1 AND period_starts_at = '2027-01-01T00:00:00.000Z'
    `, [org]);
    assert.deepEqual(nextPeriodRows[0], {
      used_microcredits: '0', reserved_microcredits: '0', used_tokens: '0',
      reserved_tokens: '0', requests_used: 0, requests_reserved: 0,
    });
  } finally {
    first.release();
    second.release();
  }
}

async function testSettlementCommitAckRecovery() {
  const org = '00000000-0000-4000-8000-000000000707';
  await createOrganization(org, { balance: 500n, creditLimit: 500n, tokenLimit: 10_000n, requestLimit: 10 });
  const client = await pool.connect();
  let requestId;
  try {
    await client.query('BEGIN');
    requestId = await createRequest(client, org, 'commit-ack-lost', 80n, 5_000n, 'running');
    await client.query(`UPDATE ai_billing_accounts SET reserved_microcredits = 80 WHERE organization_id = $1`, [org]);
    await client.query(`UPDATE ai_usage_periods SET reserved_microcredits = 80,
      reserved_tokens = 5_000, requests_reserved = 1
      WHERE organization_id = $1 AND period_starts_at = $2`, [org, PERIOD_START]);
    await client.query('COMMIT');

    const settled = await settleOnClient(client, requestId, org);
    assert.equal(settled.kind, 'settled');

    // Simulate a repair write after the settlement COMMIT succeeded but its ACK was lost.
    const repair = await client.query(`
      UPDATE ai_generation_requests
      SET status = 'settlement_pending', updated_at = now()
      WHERE id = $1 AND status IN ('running', 'settlement_pending')
      RETURNING id
    `, [requestId]);
    assert.equal(repair.rowCount, 0, 'repair must never downgrade a terminal request');
    const { rows } = await client.query(`
      SELECT r.status, a.balance_microcredits, a.reserved_microcredits,
        (SELECT count(*) FROM ai_usage_events WHERE request_id = r.id) AS events,
        (SELECT count(*) FROM ai_credit_ledger WHERE request_id = r.id AND kind = 'usage') AS debits
      FROM ai_generation_requests r
      JOIN ai_billing_accounts a USING (organization_id)
      WHERE r.id = $1
    `, [requestId]);
    assert.deepEqual(rows[0], {
      status: 'succeeded', balance_microcredits: '455', reserved_microcredits: '0',
      events: '1', debits: '1',
    });
  } finally {
    client.release();
  }
}

async function testMultipleProviderAttempts() {
  const org = '00000000-0000-4000-8000-000000000808';
  await createOrganization(org, { balance: 500n, creditLimit: 500n, tokenLimit: 10_000n, requestLimit: 10 });
  const client = await pool.connect();
  let requestId;
  try {
    await client.query('BEGIN');
    requestId = await createRequest(client, org, 'two-provider-attempts', 100n, 5_000n, 'reserved');

    const wallet = await client.query(`
      UPDATE ai_billing_accounts
      SET reserved_microcredits = reserved_microcredits + 100
      WHERE organization_id = $1 AND billing_hold = false
        AND balance_microcredits - reserved_microcredits >= 100
      RETURNING organization_id
    `, [org]);
    assert.equal(wallet.rowCount, 1);
    const period = await client.query(`
      UPDATE ai_usage_periods
      SET reserved_microcredits = reserved_microcredits + 100,
          reserved_tokens = reserved_tokens + 5_000,
          requests_reserved = requests_reserved + 1
      WHERE organization_id = $1 AND period_starts_at = $2
        AND used_microcredits + reserved_microcredits + 100 <= credit_limit_microcredits
        AND used_tokens + reserved_tokens + 5_000 <= token_limit
        AND requests_used + requests_reserved + 1 <= request_limit
      RETURNING organization_id
    `, [org, PERIOD_START]);
    assert.equal(period.rowCount, 1);
    await client.query(`UPDATE ai_generation_requests
      SET status = 'running' WHERE id = $1`, [requestId]);

    await client.query(`
      INSERT INTO ai_generation_attempts (
        request_id, organization_id, attempt_number, provider_id, model_id, pricing_version,
        pricing_snapshot, reserved_microcredits, reserved_tokens, status, usage,
        customer_charge_microcredits, provider_cost_microusd
      ) VALUES
        ($1, $2, 1, 'provider-a', 'model-a', 'price-a', '{"inputRate":1}'::jsonb,
          50, 2_500, 'completed',
          '{"uncachedInputTokens":1000,"cachedInputTokens":0,"cacheWriteInputTokens":0,"outputTokens":100,"rawProviderUsage":{"attempt":1}}'::jsonb,
          30, 12),
        ($1, $2, 2, 'provider-b', 'model-b', 'price-b', '{"inputRate":2}'::jsonb,
          50, 2_500, 'completed',
          '{"uncachedInputTokens":1200,"cachedInputTokens":0,"cacheWriteInputTokens":0,"outputTokens":100,"rawProviderUsage":{"attempt":2}}'::jsonb,
          40, 16)
    `, [requestId, org]);
    await client.query(`
      INSERT INTO ai_usage_events (
        request_id, organization_id, attempt_number, provider_id, model_id, pricing_version, pricing_snapshot,
        uncached_input_tokens, cached_input_tokens, cache_write_input_tokens, output_tokens,
        customer_charge_microcredits, provider_cost_microusd, raw_provider_usage
      ) VALUES
        ($1, $2, 1, 'provider-a', 'model-a', 'price-a', '{"inputRate":1}'::jsonb, 1_000, 0, 0, 100, 30, 12, '{"attempt":1}'::jsonb),
        ($1, $2, 2, 'provider-b', 'model-b', 'price-b', '{"inputRate":2}'::jsonb, 1_200, 0, 0, 100, 40, 16, '{"attempt":2}'::jsonb)
    `, [requestId, org]);

    const { rows: usageRows } = await client.query(`
      SELECT count(*) AS attempts, sum(customer_charge_microcredits)::bigint AS charged,
        sum(uncached_input_tokens + cached_input_tokens + cache_write_input_tokens + output_tokens)::bigint AS tokens,
        count(DISTINCT pricing_version) AS pricing_versions
      FROM ai_usage_events WHERE request_id = $1
    `, [requestId]);
    assert.deepEqual(usageRows[0], {
      attempts: '2', charged: '70', tokens: '2400', pricing_versions: '2',
    });

    const charge = BigInt(usageRows[0].charged);
    const actualTokens = BigInt(usageRows[0].tokens);
    await client.query(`
      INSERT INTO ai_credit_ledger (
        organization_id, request_id, event_key, kind, amount_microcredits
      ) VALUES ($1, $2, $3, 'usage', $4)
    `, [org, requestId, `request:${requestId}:usage:v1`, (-charge).toString()]);

    const settledWallet = await client.query(`
      UPDATE ai_billing_accounts
      SET balance_microcredits = balance_microcredits - $2,
          reserved_microcredits = reserved_microcredits - 100,
          billing_hold = billing_hold OR ($2::bigint > 100 OR $3::bigint > 5_000),
          billing_hold_reason = CASE WHEN billing_hold THEN billing_hold_reason
            WHEN $2::bigint > 100 THEN 'credit_reservation_overrun'
            WHEN $3::bigint > 5_000 THEN 'token_reservation_overrun' ELSE NULL END
      WHERE organization_id = $1 AND reserved_microcredits >= 100
      RETURNING organization_id
    `, [org, charge.toString(), actualTokens.toString()]);
    assert.equal(settledWallet.rowCount, 1);
    const settledPeriod = await client.query(`
      UPDATE ai_usage_periods
      SET used_microcredits = used_microcredits + $2,
          reserved_microcredits = reserved_microcredits - 100,
          used_tokens = used_tokens + $3,
          reserved_tokens = reserved_tokens - 5_000,
          requests_used = requests_used + 1,
          requests_reserved = requests_reserved - 1
      WHERE organization_id = $1 AND period_starts_at = $4
        AND reserved_microcredits >= 100 AND reserved_tokens >= 5_000
        AND requests_reserved >= 1
      RETURNING organization_id
    `, [org, charge.toString(), actualTokens.toString(), PERIOD_START]);
    assert.equal(settledPeriod.rowCount, 1);
    await client.query(`UPDATE ai_generation_requests
      SET status = 'succeeded', charged_microcredits = $2, updated_at = now()
      WHERE id = $1 AND status = 'running'`, [requestId, charge.toString()]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }

  const { rows: ledgerRows } = await pool.query(`
    SELECT count(*) AS debit_count, sum(amount_microcredits) AS debit_total
    FROM ai_credit_ledger WHERE request_id = $1 AND kind = 'usage'
  `, [requestId]);  assert.deepEqual(ledgerRows[0], { debit_count: '1', debit_total: '-70' });
  const { rows: accountRows } = await pool.query(`
    SELECT a.balance_microcredits, a.reserved_microcredits,
      p.used_microcredits, p.reserved_microcredits AS period_reserved,
      p.used_tokens, p.reserved_tokens, p.requests_used, p.requests_reserved,
      r.status, r.charged_microcredits
    FROM ai_billing_accounts a
    JOIN ai_usage_periods p USING (organization_id)
    JOIN ai_generation_requests r USING (organization_id)
    WHERE a.organization_id = $1 AND p.period_starts_at = $2 AND r.id = $3
  `, [org, PERIOD_START, requestId]);
  assert.deepEqual(accountRows[0], {
    balance_microcredits: '430', reserved_microcredits: '0',
    used_microcredits: '70', period_reserved: '0', used_tokens: '2400',
    reserved_tokens: '0', requests_used: 1, requests_reserved: 0,
    status: 'succeeded', charged_microcredits: '70',
  });

  await assert.rejects(() => pool.query(`
    INSERT INTO ai_usage_events (
      request_id, organization_id, attempt_number, provider_id, model_id, pricing_version, pricing_snapshot,
      uncached_input_tokens, cached_input_tokens, cache_write_input_tokens, output_tokens,
      customer_charge_microcredits, raw_provider_usage
    ) VALUES ($1, $2, 2, 'provider-b', 'model-b', 'price-b', '{}'::jsonb, 1_200, 0, 0, 100, 40, '{}'::jsonb)
  `, [requestId, org]), { code: '23505' });
}

async function testReservationOverrunSetsBillingHold() {
  // Credit-cost overrun: record the complete charge, then block new admissions.
  const creditOrg = '00000000-0000-4000-8000-000000000811';
  await createOrganization(creditOrg, { balance: 500n, creditLimit: 500n, tokenLimit: 10_000n, requestLimit: 10 });
  const creditClient = await pool.connect();
  let creditRequestId;
  try {
    const reserved = await reserveOnClient(creditClient, creditOrg, 'credit-overrun', 80n, 1_000n);
    assert.equal(reserved.kind, 'reserved');
    creditRequestId = reserved.requestId;
    const settled = await settleOnClient(creditClient, creditRequestId, creditOrg, {
      chargedMicrocredits: 110n,
      actualTokens: 500n,
    });
    assert.equal(settled.kind, 'settled');
  } finally {
    creditClient.release();
  }

  let rows = await pool.query(`
    SELECT balance_microcredits, reserved_microcredits, billing_hold, billing_hold_reason
    FROM ai_billing_accounts WHERE organization_id = $1
  `, [creditOrg]);
  assert.deepEqual(rows.rows[0], {
    balance_microcredits: '390', reserved_microcredits: '0',
    billing_hold: true, billing_hold_reason: 'credit_reservation_overrun',
  });
  const blockedCreditClient = await pool.connect();
  try {
    const deniedCredit = await reserveOnClient(
      blockedCreditClient, creditOrg, 'blocked-after-credit-overrun', 10n, 100n);
    assert.equal(deniedCredit.kind, 'denied');
  } finally {
    blockedCreditClient.release();
  }

  // Token overrun with an in-reservation charge triggers the distinct reason.
  const tokenOrg = '00000000-0000-4000-8000-000000000812';
  await createOrganization(tokenOrg, { balance: 500n, creditLimit: 500n, tokenLimit: 10_000n, requestLimit: 10 });
  const tokenClient = await pool.connect();
  let tokenRequestId;
  try {
    const reserved = await reserveOnClient(tokenClient, tokenOrg, 'token-overrun', 80n, 1_000n);
    assert.equal(reserved.kind, 'reserved');
    tokenRequestId = reserved.requestId;
    const settled = await settleOnClient(tokenClient, tokenRequestId, tokenOrg, {
      chargedMicrocredits: 45n,
      actualTokens: 1_500n,
    });
    assert.equal(settled.kind, 'settled');
  } finally {
    tokenClient.release();
  }

  rows = await pool.query(`
    SELECT balance_microcredits, reserved_microcredits, billing_hold, billing_hold_reason
    FROM ai_billing_accounts WHERE organization_id = $1
  `, [tokenOrg]);
  assert.deepEqual(rows.rows[0], {
    balance_microcredits: '455', reserved_microcredits: '0',
    billing_hold: true, billing_hold_reason: 'token_reservation_overrun',
  });
  const blockedTokenClient = await pool.connect();
  try {
    const deniedTokens = await reserveOnClient(
      blockedTokenClient, tokenOrg, 'blocked-after-token-overrun', 10n, 100n);
    assert.equal(deniedTokens.kind, 'denied');
  } finally {
    blockedTokenClient.release();
  }
}

async function testTenantIsolationConstraints() {
  const owner = '00000000-0000-4000-8000-000000000909';
  const other = '00000000-0000-4000-8000-000000000910';
  await createOrganization(owner, { balance: 100n });
  await createOrganization(other, { balance: 100n });
  const requestId = await createRequest(pool, owner, 'tenant-owner-request', 10n, 1_000n, 'running');

  const settlementClient = await pool.connect();
  try {
    await assert.rejects(
      () => settleOnClient(settlementClient, requestId, other, {
        chargedMicrocredits: 1n, actualTokens: 1n,
      }),
      /request must belong to the organization being settled/,
    );
    await assert.rejects(
      () => releaseOnClient(settlementClient, requestId, other, {
        classification: 'not_dispatched', source: 'pre_dispatch_adapter',
      }),
      /request must belong to the organization releasing it/,
    );
  } finally {
    settlementClient.release();
  }

  await assert.rejects(() => pool.query(`
    INSERT INTO ai_usage_events (
      request_id, organization_id, attempt_number, provider_id, model_id, pricing_version, pricing_snapshot,
      uncached_input_tokens, cached_input_tokens, cache_write_input_tokens, output_tokens,
      customer_charge_microcredits, raw_provider_usage
    ) VALUES ($1, $2, 1, 'provider', 'model', 'price-v1', '{}'::jsonb, 100, 0, 0, 10, 5, '{}'::jsonb)
  `, [requestId, other]), { code: '23503' });

  await assert.rejects(() => pool.query(`
    INSERT INTO ai_credit_ledger (
      organization_id, request_id, event_key, kind, amount_microcredits
    ) VALUES ($1, $2, 'cross-tenant-ledger-entry', 'usage', -5)
  `, [other, requestId]), { code: '23503' });

  await assert.rejects(() => pool.query(`
    INSERT INTO ai_generation_requests (
      organization_id, user_id, idempotency_key, request_hash, status,
      provider_id, model_id, pricing_version, pricing_snapshot,
      period_starts_at, reserved_microcredits, reserved_tokens
    ) VALUES ($1, $2, 'missing-period', 'hash', 'reserved', 'provider', 'model',
      'price-v1', '{}'::jsonb, '2027-02-01T00:00:00.000Z', 0, 0)
  `, [owner, USER_ID]), { code: '23503' });
}

async function testUsageLedgerUniqueness() {
  const org = '00000000-0000-4000-8000-000000000919';
  await createOrganization(org, { balance: 500n });
  const unprovenFailureId = await createRequest(
    pool, org, 'unproven-failure', 0n, 0n, 'running');
  await assert.rejects(
    () => pool.query(`
      UPDATE ai_generation_requests
      SET status = 'failed',
          provider_outcome_evidence = $2::jsonb
      WHERE id = $1
    `, [unprovenFailureId, JSON.stringify({
      classification: 'not_dispatched',
      source: 'provider_status_api',
      reference: 'status-without-not-executed-proof',
    })]),
    { code: '23514' },
    'failed requests must contain authoritative non-execution evidence',
  );

  const requestId = await createRequest(pool, org, 'single-usage-debit', 0n, 0n, 'succeeded');

  const immutableEntry = await pool.query(`
    INSERT INTO ai_credit_ledger (
      organization_id, request_id, event_key, kind, amount_microcredits
    ) VALUES ($1, $2, 'usage-debit:first', 'usage', -40)
    RETURNING id
  `, [org, requestId]);

  await assert.rejects(
    () => pool.query(`
      UPDATE ai_credit_ledger SET amount_microcredits = -1
      WHERE id = $1
    `, [immutableEntry.rows[0].id]),
    { code: '55000' },
    'ledger history must not be mutable',
  );
  await assert.rejects(
    () => pool.query('DELETE FROM ai_credit_ledger WHERE id = $1', [immutableEntry.rows[0].id]),
    { code: '55000' },
    'ledger history must not be deletable',
  );
  await assert.rejects(
    () => pool.query('TRUNCATE ai_credit_ledger'),
    { code: '55000' },
    'ledger history must not be truncated',
  );

  await assert.rejects(
    () => pool.query(`
      INSERT INTO ai_credit_ledger (
        organization_id, request_id, event_key, kind, amount_microcredits
      ) VALUES ($1, $2, 'usage-debit:second', 'usage', -40)
    `, [org, requestId]),
    { code: '23505' },
    'a logical request must have at most one aggregate customer usage debit',
  );

  await assert.rejects(
    () => pool.query(`
      INSERT INTO ai_credit_ledger (
        organization_id, event_key, kind, amount_microcredits
      ) VALUES ($1, 'usage-debit:without-request', 'usage', -1)
    `, [org]),
    { code: '23514' },
    'usage debits must reference their logical generation request',
  );

  const { rows } = await pool.query(`
    SELECT count(*)::integer AS usage_entries
    FROM ai_credit_ledger
    WHERE organization_id = $1 AND request_id = $2 AND kind = 'usage'
  `, [org, requestId]);
  assert.equal(rows[0].usage_entries, 1);
}

async function grantCredits(orgId, eventId, amount) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const eventKey = `stripe:event:${eventId}`;
    const externalReference = `stripe:${eventId}`;
    const entry = await client.query(`
      INSERT INTO ai_credit_ledger (
        organization_id, event_key, kind, amount_microcredits, external_reference
      ) VALUES ($1, $2, 'grant', $3, $4)
      ON CONFLICT DO NOTHING
      RETURNING id
    `, [orgId, eventKey, amount.toString(), externalReference]);

    if (entry.rowCount === 0) {
      const existing = await client.query(`
        SELECT organization_id, event_key, kind, amount_microcredits, external_reference
        FROM ai_credit_ledger
        WHERE (organization_id = $1 AND event_key = $2)
           OR external_reference = $3
        FOR UPDATE
      `, [orgId, eventKey, externalReference]);
      const row = existing.rows[0];
      const exactReplay = existing.rowCount === 1 &&
        row.organization_id === orgId && row.event_key === eventKey &&
        row.kind === 'grant' && row.amount_microcredits === amount.toString() &&
        row.external_reference === externalReference;
      if (!exactReplay) throw new Error('payment event idempotency conflict');
      await client.query('COMMIT');
      return 'duplicate';
    }

    const updated = await client.query(`
      UPDATE ai_billing_accounts SET balance_microcredits = balance_microcredits + $2,
        updated_at = now() WHERE organization_id = $1 RETURNING organization_id
    `, [orgId, amount.toString()]);
    assert.equal(updated.rowCount, 1, 'wallet must exist before a grant is committed');
    await client.query('COMMIT');
    return 'granted';
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function applyUsageRefund(orgId, originalEntryId, eventKey, amount) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const original = await client.query(`
      SELECT amount_microcredits, kind FROM ai_credit_ledger
      WHERE id = $1 AND organization_id = $2 FOR UPDATE
    `, [originalEntryId, orgId]);
    assert.equal(original.rowCount, 1);
    assert.equal(original.rows[0].kind, 'usage', 'only an original usage debit can be refunded here');
    assert.ok(BigInt(original.rows[0].amount_microcredits) < 0n,
      'this helper only refunds an original usage debit');

    // Check replay before computing the remaining refundable amount. Otherwise
    // a legitimate retry of an already-applied partial refund could be denied.
    const prior = await client.query(`
      SELECT kind, amount_microcredits, reverses_entry_id
      FROM ai_credit_ledger WHERE organization_id = $1 AND event_key = $2
      FOR UPDATE
    `, [orgId, eventKey]);
    if (prior.rowCount === 1) {
      const row = prior.rows[0];
      const exactReplay = row.kind === 'refund' &&
        row.amount_microcredits === amount.toString() &&
        row.reverses_entry_id === originalEntryId;
      if (!exactReplay) throw new Error('refund event idempotency conflict');
      await client.query('COMMIT');
      return { kind: 'duplicate' };
    }

    const reversed = await client.query(`
      SELECT COALESCE(sum(amount_microcredits), 0)::bigint AS reversed_amount
      FROM ai_credit_ledger WHERE reverses_entry_id = $1 AND organization_id = $2
    `, [originalEntryId, orgId]);
    const refundable = -BigInt(original.rows[0].amount_microcredits) -
      BigInt(reversed.rows[0].reversed_amount);
    if (amount <= 0n || amount > refundable) {
      await client.query('ROLLBACK');
      return { kind: 'denied', refundable };
    }

    const inserted = await client.query(`
      INSERT INTO ai_credit_ledger (
        organization_id, request_id, event_key, kind,
        amount_microcredits, reverses_entry_id
      ) VALUES ($1, NULL, $2, 'refund', $3, $4)
      ON CONFLICT (organization_id, event_key) DO NOTHING
      RETURNING id
    `, [orgId, eventKey, amount.toString(), originalEntryId]);
    assert.equal(inserted.rowCount, 1, 'refund event key changed concurrently; retry and verify the stored event');
    const updated = await client.query(`UPDATE ai_billing_accounts
      SET balance_microcredits = balance_microcredits + $2
      WHERE organization_id = $1 RETURNING organization_id`, [orgId, amount.toString()]);
    assert.equal(updated.rowCount, 1);
    await client.query('COMMIT');
    return { kind: 'refunded', refundable: refundable - amount };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function testRefundCannotExceedOriginalDebit() {
  const org = '00000000-0000-4000-8000-000000000313';
  await createOrganization(org, { balance: 400n });
  const requestId = await createRequest(pool, org, 'partial-refund', 0n, 0n, 'succeeded');
  const { rows } = await pool.query(`
    INSERT INTO ai_credit_ledger (
      organization_id, request_id, event_key, kind, amount_microcredits
    ) VALUES ($1, $2, 'original-usage-debit', 'usage', -100)
    RETURNING id
  `, [org, requestId]);
  const originalEntryId = rows[0].id;
  await pool.query(`UPDATE ai_billing_accounts
    SET balance_microcredits = balance_microcredits - 100 WHERE organization_id = $1`, [org]);

  const refunds = await Promise.all([
    applyUsageRefund(org, originalEntryId, 'refund-part-1', 60n),
    applyUsageRefund(org, originalEntryId, 'refund-part-2', 60n),
  ]);
  assert.equal(refunds.filter((result) => result.kind === 'refunded').length, 1);
  assert.equal(refunds.filter((result) => result.kind === 'denied').length, 1);
  assert.equal(refunds.find((result) => result.kind === 'denied')?.refundable, 40n);

  const successfulKey = refunds[0].kind === 'refunded' ? 'refund-part-1' : 'refund-part-2';
  assert.equal((await applyUsageRefund(org, originalEntryId, successfulKey, 60n)).kind, 'duplicate');
  await assert.rejects(
    () => applyUsageRefund(org, originalEntryId, successfulKey, 50n),
    /refund event idempotency conflict/,
  );

  const { rows: finalRows } = await pool.query(`
    SELECT a.balance_microcredits,
      (SELECT sum(amount_microcredits) FROM ai_credit_ledger
        WHERE reverses_entry_id = $2) AS refunded_total,
      (SELECT count(*) FROM ai_credit_ledger WHERE reverses_entry_id = $2) AS refund_events
    FROM ai_billing_accounts a WHERE a.organization_id = $1
  `, [org, originalEntryId]);
  assert.deepEqual(finalRows[0], {
    balance_microcredits: '360', refunded_total: '60', refund_events: '1',
  });
}

async function testDuplicatePaymentGrant() {
  const org = '00000000-0000-4000-8000-000000000303';
  await createOrganization(org, { balance: 0n });
  const results = await Promise.all([
    grantCredits(org, 'evt_usage_credit_demo', 500n),
    grantCredits(org, 'evt_usage_credit_demo', 500n),
  ]);
  assert.equal(results.filter((value) => value === 'granted').length, 1);
  assert.equal(results.filter((value) => value === 'duplicate').length, 1);
  await assert.rejects(
    () => grantCredits(org, 'evt_usage_credit_demo', 600n),
    /payment event idempotency conflict/,
  );
  const { rows } = await pool.query(`
    SELECT balance_microcredits FROM ai_billing_accounts WHERE organization_id = $1
  `, [org]);
  assert.equal(rows[0].balance_microcredits, '500');
}

async function testPeriodQuotaRollback() {
  const org = '00000000-0000-4000-8000-000000000404';
  await createOrganization(org, { balance: 1_000n, creditLimit: 10n, tokenLimit: 10n, requestLimit: 1 });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const requestId = await createRequest(client, org, 'quota-denied', 50n, 50n);
    const account = await client.query(`UPDATE ai_billing_accounts
      SET reserved_microcredits = reserved_microcredits + 50
      WHERE organization_id = $1 AND billing_hold = false
        AND balance_microcredits - reserved_microcredits >= 50
      RETURNING organization_id`, [org]);
    assert.equal(account.rowCount, 1);
    const period = await client.query(`UPDATE ai_usage_periods
      SET reserved_microcredits = reserved_microcredits + 50,
          reserved_tokens = reserved_tokens + 50,
          requests_reserved = requests_reserved + 1
      WHERE organization_id = $1 AND period_starts_at = $2
        AND used_microcredits + reserved_microcredits + 50 <= credit_limit_microcredits
        AND used_tokens + reserved_tokens + 50 <= token_limit
        AND requests_used + requests_reserved + 1 <= request_limit
      RETURNING organization_id`, [org, PERIOD_START]);
    assert.equal(period.rowCount, 0);
    await client.query('ROLLBACK');
    assert.ok(requestId);
  } finally {
    client.release();
  }
  const { rows } = await pool.query(`
    SELECT a.reserved_microcredits, p.reserved_microcredits AS period_reserved,
      (SELECT count(*) FROM ai_generation_requests WHERE organization_id = $1) AS request_count
    FROM ai_billing_accounts a JOIN ai_usage_periods p USING (organization_id)
    WHERE a.organization_id = $1
  `, [org]);
  assert.deepEqual(rows[0], { reserved_microcredits: '0', period_reserved: '0', request_count: '0' });
}

try {
  const version = await assertPostgres19();
  await resetSchema();
  // Triggers are removed with their tables, but their functions remain.
  // A second initialization verifies the DDL is safe to apply again.
  await resetSchema();
  await testConcurrentReservation();
  await testIdempotencyUnderConcurrency();
  await testPeriodQuotaRollback();
  await testReleaseIsAtomicAndIdempotent();
  await testUnknownRequestReleaseRequiresProviderProof();
  await testSettlementRace();
  await testSettlementCommitAckRecovery();
  await testMultipleProviderAttempts();
  await testReservationOverrunSetsBillingHold();
  await testTenantIsolationConstraints();
  await testUsageLedgerUniqueness();
  await testRefundCannotExceedOriginalDebit();
  await testDuplicatePaymentGrant();
  process.stdout.write(JSON.stringify({
    status: 'passed',
    postgres: version,
    tests: [
      'independent-session reservation race blocks and admits one request',
      'concurrent idempotency replay reserves once and rejects payload mismatch',
      'period quota denial rolls back wallet and idempotency insert',
      'concurrent releases return wallet and period counters exactly once',
      'unknown requests are released only after authoritative provider non-dispatch proof',
      'independent settlement workers cannot double-debit; old-period settlement leaves the new period untouched',
      'lost settlement acknowledgement cannot downgrade or double-charge',
      'multiple provider attempts retain separate model pricing and usage rows',
      'credit and token reservation overruns settle actual usage and block new reservations',
      'composite foreign keys reject cross-tenant records and missing billing periods',
      'one aggregate usage debit per logical request is enforced by PostgreSQL',
      'billing schema and trigger function can be recreated safely',
      'partial refunds cannot reverse more than the original debit',
      'duplicate payment webhook cannot grant credits twice',
    ],
  }, null, 2) + '\n');
} finally {
  await pool.end();
}