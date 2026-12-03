CREATE TABLE ai_billing_accounts (
  organization_id uuid PRIMARY KEY,
  balance_microcredits bigint NOT NULL DEFAULT 0,
  reserved_microcredits bigint NOT NULL DEFAULT 0 CHECK (reserved_microcredits >= 0),
  billing_hold boolean NOT NULL DEFAULT false,
  billing_hold_reason text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (billing_hold AND billing_hold_reason IS NOT NULL) OR
    (NOT billing_hold AND billing_hold_reason IS NULL)
  )
);

-- Keep one row per organization and billing period. Never reset these counters
-- in place: an in-flight request may still need to settle against an older period.
CREATE TABLE ai_usage_periods (
  organization_id uuid NOT NULL REFERENCES ai_billing_accounts(organization_id),
  period_starts_at timestamptz NOT NULL,
  period_ends_at timestamptz NOT NULL,
  credit_limit_microcredits bigint,
  used_microcredits bigint NOT NULL DEFAULT 0,
  reserved_microcredits bigint NOT NULL DEFAULT 0,
  token_limit bigint,
  used_tokens bigint NOT NULL DEFAULT 0,
  reserved_tokens bigint NOT NULL DEFAULT 0,
  request_limit integer,
  requests_used integer NOT NULL DEFAULT 0,
  requests_reserved integer NOT NULL DEFAULT 0,
  PRIMARY KEY (organization_id, period_starts_at),
  CHECK (period_ends_at > period_starts_at),
  CHECK (credit_limit_microcredits IS NULL OR credit_limit_microcredits >= 0),
  CHECK (token_limit IS NULL OR token_limit >= 0),
  CHECK (request_limit IS NULL OR request_limit >= 0),
  CHECK (used_microcredits >= 0),
  CHECK (reserved_microcredits >= 0),
  CHECK (used_tokens >= 0),
  CHECK (reserved_tokens >= 0),
  CHECK (requests_used >= 0),
  CHECK (requests_reserved >= 0)
);
CREATE TABLE ai_generation_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES ai_billing_accounts(organization_id),
  user_id uuid NOT NULL,
  idempotency_key varchar(255) NOT NULL,
  request_hash text NOT NULL,

  status text NOT NULL CHECK (status IN (
    'reserved', 'running', 'succeeded', 'failed', 'failed_billed', 'unknown', 'usage_pending', 'settlement_pending'
  )),

  provider_id text NOT NULL,
  model_id text NOT NULL,
  pricing_version text NOT NULL,
  pricing_snapshot jsonb NOT NULL,
  period_starts_at timestamptz NOT NULL,
  reserved_microcredits bigint NOT NULL CHECK (reserved_microcredits >= 0),
  reserved_tokens bigint NOT NULL CHECK (reserved_tokens >= 0),

  input_tokens bigint,
  output_tokens bigint,
  charged_microcredits bigint,
  sdk_response_id text,
  provider_request_id text,
  provider_outcome_evidence jsonb,
  result_ref text,
  result_payload jsonb,
  result_http_status integer CHECK (result_http_status IS NULL OR result_http_status BETWEEN 100 AND 599),
  provider_usage_pending jsonb,
  error_code text,

  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, user_id, idempotency_key),
  UNIQUE (id, organization_id),
  CHECK (
    status <> 'failed' OR COALESCE(
      provider_outcome_evidence->>'classification' = 'not_dispatched'
      AND provider_outcome_evidence->>'source' IN ('pre_dispatch_adapter', 'provider_status_api')
      AND (
        provider_outcome_evidence->>'source' = 'pre_dispatch_adapter'
        OR (
          provider_outcome_evidence->>'source' = 'provider_status_api'
          AND provider_outcome_evidence->>'providerStatus' = 'not_executed'
          AND NULLIF(btrim(provider_outcome_evidence->>'reference'), '') IS NOT NULL
        )
      ),
      false
    )
  ),
  FOREIGN KEY (organization_id, period_starts_at)
    REFERENCES ai_usage_periods(organization_id, period_starts_at)
);

CREATE INDEX ai_generation_requests_org_created_idx
  ON ai_generation_requests (organization_id, created_at DESC);

-- Supports the worker that reconciles abandoned or not-yet-settled requests.
CREATE INDEX ai_generation_requests_reconcile_idx
  ON ai_generation_requests (updated_at)
  WHERE status IN ('reserved', 'running', 'unknown', 'usage_pending', 'settlement_pending');

-- Durable provider attempts are committed before dispatch.
CREATE TABLE ai_generation_attempts (
  request_id uuid NOT NULL, organization_id uuid NOT NULL,
  attempt_number integer NOT NULL CHECK (attempt_number >= 1),
  provider_id text NOT NULL, model_id text NOT NULL, pricing_version text NOT NULL, pricing_snapshot jsonb NOT NULL,
  reserved_microcredits bigint NOT NULL CHECK (reserved_microcredits >= 0),
  reserved_tokens bigint NOT NULL CHECK (reserved_tokens >= 0),
  status text NOT NULL CHECK (status IN ('dispatching','unknown','usage_pending','not_dispatched','completed')),
  usage jsonb, customer_charge_microcredits bigint CHECK (customer_charge_microcredits IS NULL OR customer_charge_microcredits >= 0),
  provider_cost_microusd bigint CHECK (provider_cost_microusd IS NULL OR provider_cost_microusd >= 0),
  sdk_response_id text, provider_request_id text, provider_outcome_evidence jsonb, error_code text,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (request_id, attempt_number), UNIQUE (request_id, organization_id, attempt_number),
  FOREIGN KEY (request_id, organization_id) REFERENCES ai_generation_requests(id, organization_id),
  CHECK (status <> 'not_dispatched' OR COALESCE(
    provider_outcome_evidence->>'classification'='not_dispatched' AND
    provider_outcome_evidence->>'source' IN ('pre_dispatch_adapter','provider_status_api') AND
    (provider_outcome_evidence->>'source'='pre_dispatch_adapter' OR
      (provider_outcome_evidence->>'providerStatus'='not_executed' AND NULLIF(btrim(provider_outcome_evidence->>'reference'),'') IS NOT NULL)), false
  )),
  CHECK (status <> 'completed' OR (usage IS NOT NULL AND customer_charge_microcredits IS NOT NULL))
);
CREATE INDEX ai_generation_attempts_reconcile_idx ON ai_generation_attempts(updated_at) WHERE status IN ('dispatching','unknown','usage_pending');
CREATE TABLE ai_usage_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id uuid NOT NULL,
  organization_id uuid NOT NULL REFERENCES ai_billing_accounts(organization_id),
  attempt_number integer NOT NULL CHECK (attempt_number >= 1),
  provider_id text NOT NULL,
  model_id text NOT NULL,
  pricing_version text NOT NULL,
  pricing_snapshot jsonb NOT NULL,
  sdk_response_id text,
  provider_request_id text,
  uncached_input_tokens bigint NOT NULL CHECK (uncached_input_tokens >= 0),
  cached_input_tokens bigint NOT NULL CHECK (cached_input_tokens >= 0),
  cache_write_input_tokens bigint NOT NULL CHECK (cache_write_input_tokens >= 0),
  output_tokens bigint NOT NULL CHECK (output_tokens >= 0),
  customer_charge_microcredits bigint NOT NULL CHECK (customer_charge_microcredits >= 0),
  provider_cost_microusd bigint CHECK (provider_cost_microusd IS NULL OR provider_cost_microusd >= 0),
  raw_provider_usage jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (request_id, attempt_number),
  FOREIGN KEY (request_id, organization_id, attempt_number)
    REFERENCES ai_generation_attempts(request_id, organization_id, attempt_number)
);


CREATE TABLE ai_credit_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES ai_billing_accounts(organization_id),
  request_id uuid,
  event_key text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('grant', 'usage', 'adjustment', 'refund')),
  amount_microcredits bigint NOT NULL CHECK (amount_microcredits <> 0),
  CHECK (
    (kind = 'usage' AND amount_microcredits < 0) OR
    (kind IN ('grant', 'refund') AND amount_microcredits > 0) OR
    kind = 'adjustment'
  ),
  CHECK (kind <> 'usage' OR request_id IS NOT NULL),
  external_reference text,
  reverses_entry_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, event_key),
  UNIQUE (external_reference),
  UNIQUE (id, organization_id),
  FOREIGN KEY (request_id, organization_id)
    REFERENCES ai_generation_requests(id, organization_id),
  FOREIGN KEY (reverses_entry_id, organization_id)
    REFERENCES ai_credit_ledger(id, organization_id)
);

CREATE UNIQUE INDEX ai_credit_ledger_one_usage_debit_per_request_idx
  ON ai_credit_ledger (organization_id, request_id)
  WHERE kind = 'usage';


-- Corrections are compensating ledger events, never edits to historical entries.
CREATE OR REPLACE FUNCTION reject_ai_credit_ledger_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'ai_credit_ledger is append-only; write a compensating event'
    USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER ai_credit_ledger_append_only
BEFORE UPDATE OR DELETE ON ai_credit_ledger
FOR EACH ROW
EXECUTE FUNCTION reject_ai_credit_ledger_mutation();

CREATE TRIGGER ai_credit_ledger_no_truncate
BEFORE TRUNCATE ON ai_credit_ledger
FOR EACH STATEMENT
EXECUTE FUNCTION reject_ai_credit_ledger_mutation();

CREATE INDEX ai_credit_ledger_org_created_idx
  ON ai_credit_ledger (organization_id, created_at DESC);