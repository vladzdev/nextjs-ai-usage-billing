import type { NormalizedUsage } from "./pricing.js";

export interface QueryResult<Row = Record<string, unknown>> { rows: Row[]; rowCount: number | null }
export interface PgClientLike {
  query<Row = Record<string, unknown>>(text: string, values?: unknown[]): Promise<QueryResult<Row>>;
  release(): void;
}
export interface PgPoolLike {
  connect(): Promise<PgClientLike>;
  query<Row = Record<string, unknown>>(text: string, values?: unknown[]): Promise<QueryResult<Row>>;
}
export type PricingSnapshot = { version: string; [key: string]: unknown };
export type NonDispatchEvidence = {
  classification: "not_dispatched";
  source: "pre_dispatch_adapter" | "provider_status_api";
  providerStatus?: "not_executed";
  reference?: string;
  reasonCode?: string;
};
export type ReserveRequestInput = {
  organizationId: string; userId: string; idempotencyKey: string; requestHash: string;
  providerId: string; modelId: string; pricing: PricingSnapshot; periodStartsAt: string;
  reservedMicrocredits: bigint; reservedTokens: bigint;
};

const sql = (...lines: string[]) => lines.join("\n");
const toJson = (value: unknown) => JSON.stringify(value, (_key, v) => typeof v === "bigint" ? v.toString() : v);
const nonNegative = (value: bigint, field: string) => {
  if (value < 0n) throw new RangeError(field + " must be non-negative");
};
const tokensOf = (u: NormalizedUsage) => {
  const values = [u.uncachedInputTokens, u.cachedInputTokens, u.cacheWriteInputTokens, u.outputTokens];
  for (const n of values) if (!Number.isSafeInteger(n) || n < 0) throw new TypeError("Invalid normalized token count");
  return values.reduce((sum, n) => sum + BigInt(n), 0n);
};
class AdmissionDenied extends Error {}

type RequestRow = {
  id: string; status: string; request_hash: string; reserved_microcredits: string;
  reserved_tokens: string; period_starts_at: string; result_payload: unknown;
  result_http_status: number | null;
};
type AttemptRow = {
  request_id: string; organization_id: string; attempt_number: number; provider_id: string;
  model_id: string; pricing_version: string; pricing_snapshot: Record<string, unknown>;
  reserved_microcredits: string; reserved_tokens: string; status: string; usage: NormalizedUsage | null;
  customer_charge_microcredits: string | null; provider_cost_microusd: string | null;
  sdk_response_id: string | null; provider_request_id: string | null;
  provider_outcome_evidence?: NonDispatchEvidence | null;
};

export class PostgresBillingStore {
  constructor(private readonly pool: PgPoolLike) {}

  private async transaction<T>(fn: (client: PgClientLike) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async reserveRequest(input: ReserveRequestInput): Promise<
    | { kind: "reserved"; requestId: string }
    | { kind: "in_progress"; requestId: string; status: string }
    | { kind: "replay"; requestId: string; status: string; result: unknown; httpStatus: number | null }
    | { kind: "conflict" }
    | { kind: "denied" }
  > {
    nonNegative(input.reservedMicrocredits, "reservedMicrocredits");
    nonNegative(input.reservedTokens, "reservedTokens");
    try {
      return await this.transaction(async (c) => {
        const created = await c.query<{ id: string }>(sql(
          "INSERT INTO ai_generation_requests (organization_id,user_id,idempotency_key,request_hash,status,",
          "provider_id,model_id,pricing_version,pricing_snapshot,period_starts_at,reserved_microcredits,reserved_tokens)",
          "VALUES ($1,$2,$3,$4,'reserved',$5,$6,$7,$8::jsonb,$9,$10,$11)",
          "ON CONFLICT (organization_id,user_id,idempotency_key) DO NOTHING RETURNING id"
        ), [
          input.organizationId,input.userId,input.idempotencyKey,input.requestHash,input.providerId,
          input.modelId,input.pricing.version,toJson(input.pricing),input.periodStartsAt,
          input.reservedMicrocredits.toString(),input.reservedTokens.toString()
        ]);
        if (!created.rows.length) {
          const found = await c.query<RequestRow>(sql(
            "SELECT id,status,request_hash,result_payload,result_http_status FROM ai_generation_requests",
            "WHERE organization_id=$1 AND user_id=$2 AND idempotency_key=$3 FOR UPDATE"
          ), [input.organizationId,input.userId,input.idempotencyKey]);
          const row = found.rows[0];
          if (!row) throw new Error("Idempotency record disappeared");
          if (row.request_hash !== input.requestHash) return { kind: "conflict" };
          if (["succeeded","failed","failed_billed"].includes(row.status)) {
            return { kind: "replay",requestId:row.id,status:row.status,result:row.result_payload,httpStatus:row.result_http_status };
          }
          return { kind: "in_progress",requestId:row.id,status:row.status };
        }

        const id = created.rows[0].id;
        const wallet = await c.query(sql(
          "UPDATE ai_billing_accounts SET reserved_microcredits=reserved_microcredits+$2,updated_at=now()",
          "WHERE organization_id=$1 AND billing_hold=false AND balance_microcredits-reserved_microcredits >= $2",
          "RETURNING organization_id"
        ), [input.organizationId,input.reservedMicrocredits.toString()]);
        if (wallet.rows.length !== 1) throw new AdmissionDenied();

        const period = await c.query(sql(
          "UPDATE ai_usage_periods SET reserved_microcredits=reserved_microcredits+$3,",
          "reserved_tokens=reserved_tokens+$4,requests_reserved=requests_reserved+1",
          "WHERE organization_id=$1 AND period_starts_at=$2",
          "AND (credit_limit_microcredits IS NULL OR used_microcredits+reserved_microcredits+$3<=credit_limit_microcredits)",
          "AND (token_limit IS NULL OR used_tokens+reserved_tokens+$4<=token_limit)",
          "AND (request_limit IS NULL OR requests_used+requests_reserved+1<=request_limit)",
          "RETURNING organization_id"
        ), [input.organizationId,input.periodStartsAt,input.reservedMicrocredits.toString(),input.reservedTokens.toString()]);
        if (period.rows.length !== 1) throw new AdmissionDenied();
        return { kind: "reserved",requestId:id };
      });
    } catch (error) {
      if (error instanceof AdmissionDenied) return { kind: "denied" };
      throw error;
    }
  }

  async startAttempt(input: {
    requestId:string; organizationId:string; attemptNumber:number; providerId:string; modelId:string;
    pricing:PricingSnapshot; additionalReservedMicrocredits?:bigint; additionalReservedTokens?:bigint;
  }): Promise<void> {
    const extraCredits = input.additionalReservedMicrocredits ?? 0n;
    const extraTokens = input.additionalReservedTokens ?? 0n;
    nonNegative(extraCredits,"additionalReservedMicrocredits");
    nonNegative(extraTokens,"additionalReservedTokens");
    try {
      await this.transaction(async (c) => {
        const selected = await c.query<RequestRow>(sql(
          "SELECT id,status,reserved_microcredits,reserved_tokens,period_starts_at",
          "FROM ai_generation_requests WHERE id=$1 AND organization_id=$2 FOR UPDATE"
        ), [input.requestId,input.organizationId]);
        const request = selected.rows[0];
        if (!request) throw new Error("Billing request not found");
        const prior = await c.query<{attempt_number:number;status:string}>(
          "SELECT attempt_number,status FROM ai_generation_attempts WHERE request_id=$1 ORDER BY attempt_number FOR UPDATE",
          [input.requestId]
        );
        const expected = (prior.rows.at(-1)?.attempt_number ?? 0) + 1;
        if (input.attemptNumber !== expected) throw new Error("Provider attempts must be sequential");
        if (prior.rows.some((a) => !["completed","not_dispatched"].includes(a.status))) {
          throw new Error("Resolve the previous provider attempt before dispatch");
        }

        let reserveCredits: bigint;
        let reserveTokens: bigint;
        if (input.attemptNumber === 1) {
          if (request.status !== "reserved") throw new Error("First attempt requires a reserved request");
          reserveCredits = BigInt(request.reserved_microcredits);
          reserveTokens = BigInt(request.reserved_tokens);
        } else {
          if (!["running","unknown","usage_pending"].includes(request.status)) throw new Error("Request cannot add another attempt");
          if (extraCredits === 0n && extraTokens === 0n) throw new Error("A retry requires an incremental reservation");
          const wallet = await c.query(sql(
            "UPDATE ai_billing_accounts SET reserved_microcredits=reserved_microcredits+$2,updated_at=now()",
            "WHERE organization_id=$1 AND billing_hold=false AND balance_microcredits-reserved_microcredits >= $2",
            "RETURNING organization_id"
          ), [input.organizationId,extraCredits.toString()]);
          if (wallet.rows.length !== 1) throw new AdmissionDenied();
          const period = await c.query(sql(
            "UPDATE ai_usage_periods SET reserved_microcredits=reserved_microcredits+$3,reserved_tokens=reserved_tokens+$4",
            "WHERE organization_id=$1 AND period_starts_at=$2",
            "AND (credit_limit_microcredits IS NULL OR used_microcredits+reserved_microcredits+$3<=credit_limit_microcredits)",
            "AND (token_limit IS NULL OR used_tokens+reserved_tokens+$4<=token_limit) RETURNING organization_id"
          ), [input.organizationId,request.period_starts_at,extraCredits.toString(),extraTokens.toString()]);
          if (period.rows.length !== 1) throw new AdmissionDenied();
          await c.query(
            "UPDATE ai_generation_requests SET reserved_microcredits=reserved_microcredits+$2,reserved_tokens=reserved_tokens+$3,updated_at=now() WHERE id=$1",
            [input.requestId,extraCredits.toString(),extraTokens.toString()]
          );
          reserveCredits = extraCredits;
          reserveTokens = extraTokens;
        }

        await c.query(sql(
          "INSERT INTO ai_generation_attempts (request_id,organization_id,attempt_number,provider_id,model_id,",
          "pricing_version,pricing_snapshot,reserved_microcredits,reserved_tokens,status)",
          "VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,'dispatching')"
        ), [
          input.requestId,input.organizationId,input.attemptNumber,input.providerId,input.modelId,
          input.pricing.version,toJson(input.pricing),reserveCredits.toString(),reserveTokens.toString()
        ]);
        await c.query(
          "UPDATE ai_generation_requests SET status='running',provider_id=$2,model_id=$3,pricing_version=$4,pricing_snapshot=$5::jsonb,updated_at=now() WHERE id=$1",
          [input.requestId,input.providerId,input.modelId,input.pricing.version,toJson(input.pricing)]
        );
      });
    } catch (error) {
      if (error instanceof AdmissionDenied) throw new Error("Fallback reservation denied");
      throw error;
    }
  }

  async completeAttempt(input: {
    requestId:string;organizationId:string;attemptNumber:number;usage:NormalizedUsage;
    customerChargeMicrocredits:bigint;providerCostMicroUsd:bigint|null;
    sdkResponseId?:string|null;providerRequestId?:string|null;
    resultPayload?:unknown;resultHttpStatus?:number;
  }): Promise<void> {
    nonNegative(input.customerChargeMicrocredits,"customerChargeMicrocredits");
    if (input.providerCostMicroUsd !== null) nonNegative(input.providerCostMicroUsd,"providerCostMicroUsd");
    if (input.resultHttpStatus !== undefined && (!Number.isInteger(input.resultHttpStatus) || input.resultHttpStatus < 100 || input.resultHttpStatus > 599)) throw new RangeError("Invalid result HTTP status");
    tokensOf(input.usage);
    await this.transaction(async (c) => {
      // All lifecycle methods lock the logical request before an attempt.
      // Keep this order consistent with settleRequest to avoid row-lock cycles.
      const request = await c.query<{id:string;status:string}>(
        "SELECT id,status FROM ai_generation_requests WHERE id=$1 AND organization_id=$2 FOR UPDATE",
        [input.requestId,input.organizationId]
      );
      if (!request.rows.length) throw new Error("Billing request not found");
      if (["succeeded","failed","failed_billed"].includes(request.rows[0].status)) {
        throw new Error("Cannot complete an attempt for a terminal request");
      }
      const updated = await c.query(sql(
        "UPDATE ai_generation_attempts SET status='completed',usage=$4::jsonb,customer_charge_microcredits=$5,",
        "provider_cost_microusd=$6,sdk_response_id=$7,provider_request_id=$8,updated_at=now()",
        "WHERE request_id=$1 AND organization_id=$2 AND attempt_number=$3",
        "AND status IN ('dispatching','unknown','usage_pending') RETURNING attempt_number"
      ), [
        input.requestId,input.organizationId,input.attemptNumber,toJson(input.usage),
        input.customerChargeMicrocredits.toString(),input.providerCostMicroUsd?.toString()??null,
        input.sdkResponseId??null,input.providerRequestId??null
      ]);
      if (updated.rows.length !== 1) throw new Error("Attempt is missing or terminal");
      if (input.resultPayload !== undefined) {
        const saved = await c.query(
          "UPDATE ai_generation_requests SET result_payload=$3::jsonb,result_http_status=$4,updated_at=now() WHERE id=$1 AND organization_id=$2 AND status NOT IN ('succeeded','failed','failed_billed') RETURNING id",
          [input.requestId,input.organizationId,toJson(input.resultPayload),input.resultHttpStatus ?? 200]
        );
        if (saved.rows.length !== 1) throw new Error("Could not persist the completed provider result");
      }
    });
  }

  async markAttemptUnknown(requestId:string,organizationId:string,attemptNumber:number,reason:string):Promise<void> {
    await this.transaction(async (c) => {
      const req = await c.query(
        "SELECT id FROM ai_generation_requests WHERE id=$1 AND organization_id=$2 AND status NOT IN ('succeeded','failed','failed_billed') FOR UPDATE",
        [requestId,organizationId]
      );
      if (!req.rows.length) throw new Error("Non-terminal request not found");
      const attempt = await c.query(
        "UPDATE ai_generation_attempts SET status='unknown',error_code=$4,updated_at=now() WHERE request_id=$1 AND organization_id=$2 AND attempt_number=$3 AND status IN ('dispatching','unknown','usage_pending') RETURNING attempt_number",
        [requestId,organizationId,attemptNumber,reason]
      );
      if (!attempt.rows.length) throw new Error("Attempt cannot transition to unknown");
      await c.query("UPDATE ai_generation_requests SET status='unknown',updated_at=now() WHERE id=$1",[requestId]);
    });
  }

  async markUsagePending(requestId:string,organizationId:string,attemptNumber:number,rawUsage:unknown,reason:string,resultPayload?:unknown,resultHttpStatus?:number):Promise<void> {
    await this.transaction(async (c) => {
      const req = await c.query(
        "SELECT id FROM ai_generation_requests WHERE id=$1 AND organization_id=$2 AND status NOT IN ('succeeded','failed','failed_billed') FOR UPDATE",
        [requestId,organizationId]
      );
      if (!req.rows.length) throw new Error("Non-terminal request not found");
      const attempt = await c.query(
        "UPDATE ai_generation_attempts SET status='usage_pending',usage=$4::jsonb,error_code=$5,updated_at=now() WHERE request_id=$1 AND organization_id=$2 AND attempt_number=$3 AND status IN ('dispatching','unknown','usage_pending') RETURNING attempt_number",
        [requestId,organizationId,attemptNumber,toJson(rawUsage),reason]
      );
      if (!attempt.rows.length) throw new Error("Attempt cannot transition to usage_pending");
      await c.query(
        "UPDATE ai_generation_requests SET status='usage_pending',result_payload=COALESCE($2::jsonb,result_payload),result_http_status=COALESCE($3,result_http_status),updated_at=now() WHERE id=$1",
        [requestId,resultPayload === undefined ? null : toJson(resultPayload),resultHttpStatus ?? null]
      );
    });
  }

  private assertEvidence(e:NonDispatchEvidence):void {
    if(e.classification!=="not_dispatched") throw new Error("Non-dispatch evidence required");
    if(e.source==="provider_status_api" && (e.providerStatus!=="not_executed" || !e.reference?.trim())) {
      throw new Error("Provider status must confirm not_executed and include a reference");
    }
  }

  async markAttemptNotDispatched(requestId:string,organizationId:string,attemptNumber:number,evidence:NonDispatchEvidence):Promise<void> {
    this.assertEvidence(evidence);
    await this.transaction(async (c) => {
      const req=await c.query(
        "SELECT id FROM ai_generation_requests WHERE id=$1 AND organization_id=$2 AND status NOT IN ('succeeded','failed','failed_billed') FOR UPDATE",
        [requestId,organizationId]
      );
      if(!req.rows.length) throw new Error("Non-terminal request not found");
      const result=await c.query(
        "UPDATE ai_generation_attempts SET status='not_dispatched',provider_outcome_evidence=$4::jsonb,updated_at=now() WHERE request_id=$1 AND organization_id=$2 AND attempt_number=$3 AND status IN ('dispatching','unknown','usage_pending') RETURNING attempt_number",
        [requestId,organizationId,attemptNumber,toJson(evidence)]
      );
      if(!result.rows.length) throw new Error("Attempt cannot be marked not-dispatched");
    });
  }

  async releaseRequest(requestId:string,organizationId:string,evidence:NonDispatchEvidence):Promise<"released"|"already_terminal"> {
    this.assertEvidence(evidence);
    return this.transaction(async (c) => {
      const selected=await c.query<RequestRow>(
        "SELECT id,status,reserved_microcredits,reserved_tokens,period_starts_at,request_hash,result_payload,result_http_status FROM ai_generation_requests WHERE id=$1 AND organization_id=$2 FOR UPDATE",
        [requestId,organizationId]
      );
      const request=selected.rows[0];
      if(!request) throw new Error("Billing request not found");
      if(["succeeded","failed","failed_billed"].includes(request.status)) return "already_terminal";
      const attempts=await c.query<AttemptRow>(
        "SELECT * FROM ai_generation_attempts WHERE request_id=$1 ORDER BY attempt_number FOR UPDATE",
        [requestId]
      );
      if(!attempts.rows.length) {
        if(evidence.source!=="pre_dispatch_adapter") throw new Error("No attempt exists; pre-dispatch proof is required");
      } else {
        for(const attempt of attempts.rows) {
          if(attempt.status!=="not_dispatched" || !attempt.provider_outcome_evidence) {
            throw new Error("Every provider attempt must be proven not-dispatched before release");
          }
          this.assertEvidence(attempt.provider_outcome_evidence);
        }
      }
      const wallet=await c.query(
        "UPDATE ai_billing_accounts SET reserved_microcredits=reserved_microcredits-$2,updated_at=now() WHERE organization_id=$1 AND reserved_microcredits >= $2 RETURNING organization_id",
        [organizationId,request.reserved_microcredits]
      );
      if(!wallet.rows.length) throw new Error("Wallet reservation projection is inconsistent");
      const period=await c.query(
        "UPDATE ai_usage_periods SET reserved_microcredits=reserved_microcredits-$3,reserved_tokens=reserved_tokens-$4,requests_reserved=requests_reserved-1 WHERE organization_id=$1 AND period_starts_at=$2 AND reserved_microcredits >= $3 AND reserved_tokens >= $4 AND requests_reserved >= 1 RETURNING organization_id",
        [organizationId,request.period_starts_at,request.reserved_microcredits,request.reserved_tokens]
      );
      if(!period.rows.length) throw new Error("Period reservation projection is inconsistent");
      await c.query(
        "UPDATE ai_generation_requests SET status='failed',provider_outcome_evidence=$2::jsonb,error_code='provider_not_dispatched',result_payload='{\"error\":\"Provider request was not dispatched\"}'::jsonb,result_http_status=503,updated_at=now() WHERE id=$1",
        [requestId,toJson(evidence)]
      );
      return "released";
    });
  }

  async markSettlementPending(
    requestId:string,
    organizationId:string,
    resultPayload?:unknown,
    httpStatus?:number
  ):Promise<void> {
    if (httpStatus !== undefined && (!Number.isInteger(httpStatus) || httpStatus < 100 || httpStatus > 599)) {
      throw new RangeError("Invalid result HTTP status");
    }
    await this.transaction(async (c) => {
      const selected = await c.query<{status:string}>(
        "SELECT status FROM ai_generation_requests WHERE id=$1 AND organization_id=$2 FOR UPDATE",
        [requestId,organizationId]
      );
      const status = selected.rows[0]?.status;
      if (status === undefined) throw new Error("Billing request not found");
      if (["succeeded","failed","failed_billed"].includes(status)) return;
      if (!["running","unknown","usage_pending","settlement_pending"].includes(status)) {
        throw new Error("Request cannot transition to settlement_pending");
      }
      const unresolved = await c.query<{attempt_number:number;status:string}>(
        "SELECT attempt_number,status FROM ai_generation_attempts WHERE request_id=$1 AND organization_id=$2 AND status NOT IN ('completed','not_dispatched') FOR UPDATE",
        [requestId,organizationId]
      );
      if (unresolved.rows.length > 0) {
        throw new Error("Cannot mark settlement_pending while provider attempts are unresolved");
      }
      await c.query(sql(
        "UPDATE ai_generation_requests SET status='settlement_pending',",
        "result_payload=COALESCE($3::jsonb,result_payload),result_http_status=COALESCE($4,result_http_status),updated_at=now()",
        "WHERE id=$1 AND organization_id=$2"
      ), [requestId,organizationId,resultPayload === undefined ? null : toJson(resultPayload),httpStatus ?? null]);
    });
  }

  async settleRequest(input:{
    requestId:string;organizationId:string;requestStatus:"succeeded"|"failed_billed";
    resultPayload?:unknown;httpStatus?:number;
  }):Promise<{kind:"settled"|"already_settled";result:unknown;httpStatus:number|null}> {
    if(input.httpStatus !== undefined && (!Number.isInteger(input.httpStatus)||input.httpStatus<100||input.httpStatus>599)) throw new RangeError("Invalid HTTP status");
    return this.transaction(async (c) => {
      const selected=await c.query<RequestRow>(
        "SELECT id,status,reserved_microcredits,reserved_tokens,period_starts_at,request_hash,result_payload,result_http_status FROM ai_generation_requests WHERE id=$1 AND organization_id=$2 FOR UPDATE",
        [input.requestId,input.organizationId]
      );
      const request=selected.rows[0];
      if(!request) throw new Error("Billing request not found");
      if(["succeeded","failed","failed_billed"].includes(request.status)) {
        return {kind:"already_settled",result:request.result_payload,httpStatus:request.result_http_status};
      }
      if(!["running","unknown","usage_pending","settlement_pending"].includes(request.status)) {
        throw new Error("Cannot settle request in state "+request.status);
      }
      const resultPayload = input.resultPayload === undefined ? request.result_payload : input.resultPayload;
      if (resultPayload === null || resultPayload === undefined) throw new Error("A durable result payload must be saved before settlement");
      const httpStatus = input.httpStatus ?? request.result_http_status ?? 200;
      const rows=await c.query<AttemptRow>(
        "SELECT * FROM ai_generation_attempts WHERE request_id=$1 ORDER BY attempt_number FOR UPDATE",
        [input.requestId]
      );
      if(!rows.rows.length) throw new Error("No provider attempt exists");
      if(rows.rows.some(a=>!["completed","not_dispatched"].includes(a.status))) {
        throw new Error("Resolve every provider attempt before settlement");
      }
      const billable=rows.rows.filter(a=>a.status==="completed");
      if(!billable.length) throw new Error("No completed attempt exists");

      let charge=0n,providerCost=0n,tokenTotal=0n,inputTotal=0n,outputTotal=0n;
      for(const attempt of billable) {
        if(!attempt.usage) throw new Error("Completed attempt is missing usage");
        charge+=BigInt(attempt.customer_charge_microcredits??"0");
        providerCost+=BigInt(attempt.provider_cost_microusd??"0");
        tokenTotal+=tokensOf(attempt.usage);
        inputTotal+=BigInt(attempt.usage.uncachedInputTokens)+BigInt(attempt.usage.cachedInputTokens)+BigInt(attempt.usage.cacheWriteInputTokens);
        outputTotal+=BigInt(attempt.usage.outputTokens);
      }
      const wallet=await c.query(sql(
        "UPDATE ai_billing_accounts SET balance_microcredits=balance_microcredits-$2,reserved_microcredits=reserved_microcredits-$3,",
        "billing_hold=billing_hold OR ($2::bigint>$3::bigint OR $4::bigint>$5::bigint OR balance_microcredits-$2::bigint < reserved_microcredits-$3::bigint),",
        "billing_hold_reason=CASE WHEN billing_hold THEN billing_hold_reason WHEN $2::bigint>$3::bigint THEN 'credit_reservation_overrun'",
        "WHEN $4::bigint>$5::bigint THEN 'token_reservation_overrun'",
        "WHEN balance_microcredits-$2::bigint < reserved_microcredits-$3::bigint THEN 'outstanding_reservations_underfunded' ELSE NULL END,updated_at=now()",
        "WHERE organization_id=$1 AND reserved_microcredits >= $3 RETURNING organization_id"
      ),[input.organizationId,charge.toString(),request.reserved_microcredits,tokenTotal.toString(),request.reserved_tokens]);
      if(!wallet.rows.length) throw new Error("Wallet reservation projection is inconsistent");

      const period=await c.query(sql(
        "UPDATE ai_usage_periods SET used_microcredits=used_microcredits+$3,reserved_microcredits=reserved_microcredits-$4,",
        "used_tokens=used_tokens+$5,reserved_tokens=reserved_tokens-$6,requests_used=requests_used+1,requests_reserved=requests_reserved-1",
        "WHERE organization_id=$1 AND period_starts_at=$2 AND reserved_microcredits >= $4 AND reserved_tokens >= $6",
        "AND requests_reserved >= 1 RETURNING organization_id"
      ),[input.organizationId,request.period_starts_at,charge.toString(),request.reserved_microcredits,tokenTotal.toString(),request.reserved_tokens]);
      if(!period.rows.length) throw new Error("Period reservation projection is inconsistent");

      for(const attempt of billable) {
        const u=attempt.usage as NormalizedUsage;
        await c.query(sql(
          "INSERT INTO ai_usage_events (request_id,organization_id,attempt_number,provider_id,model_id,pricing_version,",
          "pricing_snapshot,sdk_response_id,provider_request_id,uncached_input_tokens,cached_input_tokens,cache_write_input_tokens,",
          "output_tokens,customer_charge_microcredits,provider_cost_microusd,raw_provider_usage)",
          "VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,$12,$13,$14,$15,$16::jsonb)"
        ),[
          input.requestId,input.organizationId,attempt.attempt_number,attempt.provider_id,attempt.model_id,
          attempt.pricing_version,toJson(attempt.pricing_snapshot),attempt.sdk_response_id,attempt.provider_request_id,
          u.uncachedInputTokens,u.cachedInputTokens,u.cacheWriteInputTokens,u.outputTokens,
          attempt.customer_charge_microcredits,attempt.provider_cost_microusd,toJson(u.rawProviderUsage??u)
        ]);
      }
      if(charge>0n) await c.query(
        "INSERT INTO ai_credit_ledger (organization_id,request_id,event_key,kind,amount_microcredits) VALUES ($1,$2,$3,'usage',$4)",
        [input.organizationId,input.requestId,"request:"+input.requestId+":usage:v1",(-charge).toString()]
      );
      await c.query(
        "UPDATE ai_generation_requests SET status=$2,charged_microcredits=$3,input_tokens=$4,output_tokens=$5,result_payload=$6::jsonb,result_http_status=$7,updated_at=now() WHERE id=$1",
        [input.requestId,input.requestStatus,charge.toString(),inputTotal.toString(),outputTotal.toString(),toJson(resultPayload),httpStatus]
      );
      return {kind:"settled",result:resultPayload,httpStatus};
    });
  }

  async reconciliationCandidates(staleSeconds=60):Promise<Array<{id:string;status:string;updated_at:string;attempts:Array<{attempt_number:number;status:string}>}>> {
    if(!Number.isSafeInteger(staleSeconds)||staleSeconds<1) throw new RangeError("staleSeconds must be positive");
    const result=await this.pool.query<{ id:string; status:string; updated_at:string; attempts:Array<{attempt_number:number;status:string}> }>(sql(
      "SELECT r.id,r.status,r.updated_at,COALESCE(jsonb_agg(jsonb_build_object('attempt_number',a.attempt_number,'status',a.status)",
      "ORDER BY a.attempt_number) FILTER (WHERE a.attempt_number IS NOT NULL),'[]'::jsonb) AS attempts",
      "FROM ai_generation_requests r LEFT JOIN ai_generation_attempts a ON a.request_id=r.id AND a.organization_id=r.organization_id",
      "WHERE r.status IN ('reserved','running','unknown','usage_pending','settlement_pending')",
      "AND r.updated_at < now()-($1::integer*interval '1 second') GROUP BY r.id ORDER BY r.updated_at"
    ),[staleSeconds]);
    return result.rows;
  }
}
