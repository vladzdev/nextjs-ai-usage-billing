import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { PostgresBillingStore } from "../.build/src/billing/postgres-store.js";
const pool = new Pool({ connectionString: process.env.DATABASE_URL ?? "postgresql://billing:billing@127.0.0.1:55432/billing_test", max: 8 });
const periodStart = "2026-12-01T00:00:00.000Z";
const periodEnd = "2027-01-01T00:00:00.000Z";
const userId = "00000000-0000-4000-8000-000000000001";
async function reset() {
  await pool.query("DROP TABLE IF EXISTS ai_credit_ledger, ai_usage_events, ai_generation_attempts, ai_generation_requests, ai_usage_periods, ai_billing_accounts CASCADE");
  await pool.query(await readFile(new URL("../db/schema.sql", import.meta.url), "utf8"));
}
async function createOrg(id, balance=2000n) {
  await pool.query("INSERT INTO ai_billing_accounts (organization_id,balance_microcredits) VALUES ($1,$2)", [id,balance.toString()]);
  await pool.query("INSERT INTO ai_usage_periods (organization_id,period_starts_at,period_ends_at,credit_limit_microcredits,token_limit,request_limit) VALUES ($1,$2,$3,2000,20000,20)", [id,periodStart,periodEnd]);
}
const pricing = { version:"price-v1", customerRates:{input:"2",output:"8"}, providerRates:{input:"1",output:"2"} };
try {
  // A fake-client contract test protects the lock order: completion must lock
  // the logical request before touching its provider-attempt row.
  {
    const statements = [];
    const fakeClient = {
      async query(statement) {
        statements.push(statement);
        if (statement.includes("SELECT id,status FROM ai_generation_requests")) {
          return { rows: [{ id: "request-lock-order", status: "running" }], rowCount: 1 };
        }
        if (statement.includes("UPDATE ai_generation_attempts")) {
          return { rows: [{ attempt_number: 1 }], rowCount: 1 };
        }
        if (statement.includes("UPDATE ai_generation_requests SET result_payload")) {
          return { rows: [{ id: "request-lock-order" }], rowCount: 1 };
        }
        return { rows: [], rowCount: 1 };
      },
      release() {},
    };
    const fakePool = {
      async connect() { return fakeClient; },
      async query(statement) { return fakeClient.query(statement); },
    };
    const lockOrderStore = new PostgresBillingStore(fakePool);
    await lockOrderStore.completeAttempt({
      requestId: "request-lock-order",
      organizationId: "00000000-0000-4000-8000-000000000999",
      attemptNumber: 1,
      usage: {
        uncachedInputTokens: 1, cachedInputTokens: 0,
        cacheWriteInputTokens: 0, outputTokens: 1,
        rawProviderUsage: { inputTokens: 1, outputTokens: 1 },
      },
      customerChargeMicrocredits: 1n,
      providerCostMicroUsd: 1n,
      resultPayload: { text: "lock-order-test" },
    });
    const dataStatements = statements.filter((statement) => !["BEGIN", "COMMIT"].includes(statement));
    assert.match(dataStatements[0], /SELECT id,status FROM ai_generation_requests.*FOR UPDATE/s);
    assert.match(dataStatements[1], /UPDATE ai_generation_attempts/);
  }

  const version = await pool.query("SELECT current_setting('server_version_num')::integer AS n");
  assert.ok(version.rows[0].n >= 190000 && version.rows[0].n < 200000);
  await reset();
  const store = new PostgresBillingStore(pool);
  const org = "00000000-0000-4000-8000-000000000951";
  await createOrg(org);
  const base = { organizationId:org,userId,idempotencyKey:"store-main",requestHash:"hash-1",providerId:"provider-a",modelId:"model-a",pricing,periodStartsAt:periodStart,reservedMicrocredits:500n,reservedTokens:5000n };
  const admission = await store.reserveRequest(base);
  assert.equal(admission.kind,"reserved");
  const requestId = admission.requestId;
  assert.equal((await store.reserveRequest(base)).kind,"in_progress");
  assert.equal((await store.reserveRequest({...base,requestHash:"other"})).kind,"conflict");
  await store.startAttempt({requestId,organizationId:org,attemptNumber:1,providerId:"provider-a",modelId:"model-a",pricing});
  let rows = await pool.query("SELECT status,pricing_snapshot FROM ai_generation_attempts WHERE request_id=$1",[requestId]);
  assert.equal(rows.rows[0].status,"dispatching");
  assert.deepEqual(rows.rows[0].pricing_snapshot,pricing);
  await store.completeAttempt({
    requestId,organizationId:org,attemptNumber:1,
    usage:{uncachedInputTokens:100,cachedInputTokens:10,cacheWriteInputTokens:0,outputTokens:20,rawProviderUsage:{inputTokens:110,outputTokens:20}},
    customerChargeMicrocredits:35n,providerCostMicroUsd:8n,sdkResponseId:"sdk-resp",providerRequestId:"provider-req",
    resultPayload:{text:"durable answer"},resultHttpStatus:200,
  });
  await store.markSettlementPending(requestId,org);
  const result = await store.settleRequest({requestId,organizationId:org,requestStatus:"succeeded"});
  assert.equal(result.kind,"settled");
  const replay = await store.settleRequest({requestId,organizationId:org,requestStatus:"succeeded",resultPayload:{text:"wrong"},httpStatus:200});
  assert.equal(replay.kind,"already_settled");
  assert.deepEqual(replay.result,{text:"durable answer"});
  rows = await pool.query("SELECT a.balance_microcredits,a.reserved_microcredits,p.used_microcredits,p.used_tokens,r.status,r.result_payload,(SELECT count(*) FROM ai_usage_events WHERE request_id=r.id) AS events,(SELECT count(*) FROM ai_credit_ledger WHERE request_id=r.id AND kind='usage') AS debits FROM ai_billing_accounts a JOIN ai_usage_periods p USING(organization_id) JOIN ai_generation_requests r USING(organization_id) WHERE r.id=$1",[requestId]);
  assert.deepEqual(rows.rows[0],{balance_microcredits:"1965",reserved_microcredits:"0",used_microcredits:"35",used_tokens:"130",status:"succeeded",result_payload:{text:"durable answer"},events:"1",debits:"1"});

  const org2 = "00000000-0000-4000-8000-000000000952";
  await createOrg(org2);
  const fallback = await store.reserveRequest({...base,organizationId:org2,idempotencyKey:"fallback",requestHash:"fallback",reservedMicrocredits:100n,reservedTokens:1000n});
  await store.startAttempt({requestId:fallback.requestId,organizationId:org2,attemptNumber:1,providerId:"provider-a",modelId:"model-a",pricing:{...pricing,version:"price-a"}});
  await store.completeAttempt({requestId:fallback.requestId,organizationId:org2,attemptNumber:1,usage:{uncachedInputTokens:40,cachedInputTokens:0,cacheWriteInputTokens:0,outputTokens:10,rawProviderUsage:{step:1}},customerChargeMicrocredits:7n,providerCostMicroUsd:2n});
  await store.startAttempt({requestId:fallback.requestId,organizationId:org2,attemptNumber:2,providerId:"provider-b",modelId:"model-b",pricing:{...pricing,version:"price-b"},additionalReservedMicrocredits:80n,additionalReservedTokens:800n});
  await store.completeAttempt({requestId:fallback.requestId,organizationId:org2,attemptNumber:2,usage:{uncachedInputTokens:50,cachedInputTokens:0,cacheWriteInputTokens:0,outputTokens:15,rawProviderUsage:{step:2}},customerChargeMicrocredits:11n,providerCostMicroUsd:3n});
  await store.settleRequest({requestId:fallback.requestId,organizationId:org2,requestStatus:"failed_billed",resultPayload:{error:"failed after fallback"},httpStatus:502});
  rows = await pool.query("SELECT count(*)::integer AS attempts,sum(customer_charge_microcredits)::text AS charges,sum(provider_cost_microusd)::text AS costs,array_agg(pricing_version ORDER BY attempt_number) AS versions FROM ai_usage_events WHERE request_id=$1",[fallback.requestId]);
  assert.deepEqual(rows.rows[0],{attempts:2,charges:"18",costs:"5",versions:["price-a","price-b"]});

  const org3 = "00000000-0000-4000-8000-000000000953";
  await createOrg(org3,500n);
  const orphan = await store.reserveRequest({...base,organizationId:org3,idempotencyKey:"orphan",requestHash:"orphan",reservedMicrocredits:100n,reservedTokens:100n});
  await pool.query("UPDATE ai_generation_requests SET updated_at = now() - interval '5 seconds' WHERE id = $1", [orphan.requestId]);
  const candidates = await store.reconciliationCandidates(1);
  assert.ok(candidates.some((row)=>row.id===orphan.requestId&&row.status==="reserved"));
  assert.equal(await store.releaseRequest(orphan.requestId,org3,{classification:"not_dispatched",source:"pre_dispatch_adapter",reasonCode:"no_attempt_record"}),"released");
  const releasedReplay = await store.reserveRequest({...base,organizationId:org3,idempotencyKey:"orphan",requestHash:"orphan",reservedMicrocredits:100n,reservedTokens:100n});
  assert.equal(releasedReplay.kind,"replay");
  assert.equal(releasedReplay.httpStatus,503);
  assert.deepEqual(releasedReplay.result,{error:"Provider request was not dispatched"});

  const org4 = "00000000-0000-4000-8000-000000000954";
  await createOrg(org4,500n);
  const unknown = await store.reserveRequest({...base,organizationId:org4,idempotencyKey:"unknown",requestHash:"unknown",reservedMicrocredits:100n,reservedTokens:100n});
  await store.startAttempt({requestId:unknown.requestId,organizationId:org4,attemptNumber:1,providerId:"provider-a",modelId:"model-a",pricing});
  await assert.rejects(
    () => store.markSettlementPending(unknown.requestId,org4,{error:"not ready"},202),
    /provider attempts are unresolved/,
  );
  await store.markAttemptUnknown(unknown.requestId,org4,1,"socket-timeout");
  await store.markAttemptUnknown(unknown.requestId,org4,1,"socket-timeout-rechecked");
  await assert.rejects(()=>store.releaseRequest(unknown.requestId,org4,{classification:"not_dispatched",source:"pre_dispatch_adapter"}),/Every provider attempt/);
  const proof={classification:"not_dispatched",source:"provider_status_api",providerStatus:"not_executed",reference:"provider-check-1"};
  await store.markAttemptNotDispatched(unknown.requestId,org4,1,proof);
  assert.equal(await store.releaseRequest(unknown.requestId,org4,proof),"released");
  // One request overruns while another request still owns a reservation.
  // New admissions stop, but the already-reserved request can still settle.
  const org5 = "00000000-0000-4000-8000-000000000955";
  await createOrg(org5,160n);
  async function reserveAndComplete(key, charge) {
    const held = await store.reserveRequest({
      ...base,organizationId:org5,idempotencyKey:key,requestHash:key,
      reservedMicrocredits:80n,reservedTokens:100n,
    });
    assert.equal(held.kind,"reserved");
    await store.startAttempt({
      requestId:held.requestId,organizationId:org5,attemptNumber:1,
      providerId:"provider-a",modelId:"model-a",pricing,
    });
    await store.completeAttempt({
      requestId:held.requestId,organizationId:org5,attemptNumber:1,
      usage:{uncachedInputTokens:1,cachedInputTokens:0,cacheWriteInputTokens:0,outputTokens:1,rawProviderUsage:{inputTokens:1,outputTokens:1}},
      customerChargeMicrocredits:charge,providerCostMicroUsd:1n,
      resultPayload:{text:key},resultHttpStatus:200,
    });
    return held.requestId;
  }
  const firstOverrun = await reserveAndComplete("first-overrun",110n);
  const secondAlreadyReserved = await reserveAndComplete("already-reserved",80n);
  assert.equal((await store.settleRequest({requestId:firstOverrun,organizationId:org5,requestStatus:"succeeded"})).kind,"settled");
  rows = await pool.query("SELECT balance_microcredits,reserved_microcredits,billing_hold,billing_hold_reason FROM ai_billing_accounts WHERE organization_id=$1",[org5]);
  assert.deepEqual(rows.rows[0],{
    balance_microcredits:"50",reserved_microcredits:"80",
    billing_hold:true,billing_hold_reason:"credit_reservation_overrun",
  });
  const deniedAfterOverrun = await store.reserveRequest({
    ...base,organizationId:org5,idempotencyKey:"blocked-after-overrun",requestHash:"blocked-after-overrun",
    reservedMicrocredits:1n,reservedTokens:1n,
  });
  assert.equal(deniedAfterOverrun.kind,"denied");
  assert.equal((await store.settleRequest({requestId:secondAlreadyReserved,organizationId:org5,requestStatus:"succeeded"})).kind,"settled");
  rows = await pool.query("SELECT balance_microcredits,reserved_microcredits,billing_hold,billing_hold_reason FROM ai_billing_accounts WHERE organization_id=$1",[org5]);
  assert.deepEqual(rows.rows[0],{
    balance_microcredits:"-30",reserved_microcredits:"0",
    billing_hold:true,billing_hold_reason:"credit_reservation_overrun",
  });

  process.stdout.write("PostgresBillingStore integration passed.\n");
} finally {
  await pool.end();
}
