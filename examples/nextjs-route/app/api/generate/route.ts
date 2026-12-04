import { generateText, type LanguageModel } from "ai";
import type { NextRequest } from "next/server";
import { calculateMicrocredits, calculateProviderCostMicroUsd, normalizeAiSdkUsage, type CreditRates, type ProviderCostRates } from "@billing/pricing.js";
import { PostgresBillingStore, type PricingSnapshot } from "@billing/postgres-store.js";

type Identity = { organizationId: string; userId: string };
type ModelConfig = {
  providerId: string; modelId: string; model: LanguageModel;
  pricing: PricingSnapshot & { requiresInputBreakdown: boolean; customerRates: CreditRates; providerRates: ProviderCostRates };
};
export type GenerateRouteDependencies = {
  store: PostgresBillingStore;
  authenticate(request: NextRequest): Promise<Identity | null>;
  resolveModel(identity: Identity, requestedModel: string): Promise<ModelConfig>;
  hashValidatedOperation(input: { prompt: string; model: string; maxOutputTokens: number }): string;
  estimateFinalPromptTokens(input: { prompt: string }, model: ModelConfig): Promise<number>;
  periodStartsAt(identity: Identity): Promise<string>;
};

export function createGeneratePOST(deps: GenerateRouteDependencies) {
  return async function POST(request: NextRequest): Promise<Response> {
    const identity = await deps.authenticate(request);
    if (!identity) return Response.json({ error: "Unauthenticated" }, { status: 401 });
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "Invalid JSON body" }, { status: 400 });
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return Response.json({ error: "Invalid request" }, { status: 400 });
    }
    const data = body as Record<string, unknown>;
    if (typeof data.prompt !== "string" || !data.prompt.length || data.prompt.length > 50000 ||
        typeof data.model !== "string" || !data.model.trim() || !Number.isSafeInteger(data.maxOutputTokens) ||
        Number(data.maxOutputTokens) < 1 || Number(data.maxOutputTokens) > 16384) {
      return Response.json({ error: "Invalid request" }, { status: 400 });
    }
    const input = { prompt: data.prompt, model: data.model, maxOutputTokens: Number(data.maxOutputTokens) };
    const idempotencyKey = request.headers.get("Idempotency-Key");
    if (!idempotencyKey || !idempotencyKey.trim() || idempotencyKey.length > 255) {
      return Response.json({ error: "A valid Idempotency-Key is required" }, { status: 400 });
    }

    const model = await deps.resolveModel(identity, input.model);
    const pricing = model.pricing;
    const estimatedInput = await deps.estimateFinalPromptTokens({ prompt: input.prompt }, model);
    if (!Number.isSafeInteger(estimatedInput) || estimatedInput < 0) return Response.json({ error: "Prompt estimate unavailable" }, { status: 422 });
    const worstInputRate = [
      pricing.customerRates.inputMicrocreditsPerMillion,
      pricing.customerRates.cachedInputMicrocreditsPerMillion,
      pricing.customerRates.cacheWriteMicrocreditsPerMillion,
    ].reduce((max, rate) => rate > max ? rate : max);
    const reserve = calculateMicrocredits({
      uncachedInputTokens: estimatedInput, cachedInputTokens: 0, cacheWriteInputTokens: 0,
      outputTokens: input.maxOutputTokens,
    }, { ...pricing.customerRates, inputMicrocreditsPerMillion: worstInputRate });
    const snapshot: PricingSnapshot = {
      ...pricing,
      customerRates: Object.fromEntries(Object.entries(pricing.customerRates).map(([k,v]) => [k,v.toString()])),
      providerRates: Object.fromEntries(Object.entries(pricing.providerRates).map(([k,v]) => [k,v.toString()])),
    };
    const admission = await deps.store.reserveRequest({
      organizationId: identity.organizationId, userId: identity.userId, idempotencyKey,
      requestHash: deps.hashValidatedOperation(input), providerId: model.providerId, modelId: model.modelId,
      pricing: snapshot, periodStartsAt: await deps.periodStartsAt(identity),
      reservedMicrocredits: reserve,
      reservedTokens: BigInt(estimatedInput) + BigInt(input.maxOutputTokens),
    });
    if (admission.kind === "denied") return Response.json({ error: "Usage limit reached" }, { status: 429 });
    if (admission.kind === "conflict") return Response.json({ error: "Idempotency conflict" }, { status: 409 });
    if (admission.kind === "replay") return Response.json(admission.result, { status: admission.httpStatus ?? 200 });
    if (admission.kind === "in_progress") return Response.json({ status: admission.status }, { status: 202, headers: { "Retry-After": "2" } });

    const requestId = admission.requestId;
    await deps.store.startAttempt({
      requestId, organizationId: identity.organizationId, attemptNumber: 1,
      providerId: model.providerId, modelId: model.modelId, pricing: snapshot,
    });
    let result;
    try {
      result = await generateText({
        model: model.model, prompt: input.prompt, maxOutputTokens: input.maxOutputTokens,
        abortSignal: request.signal, maxRetries: 0,
      });
    } catch {
      await deps.store.markAttemptUnknown(requestId, identity.organizationId, 1, "provider_outcome_unknown");
      return Response.json({ error: "Provider outcome is being reconciled", requestId }, { status: 202 });
    }
    if (result.steps.length !== 1) {
      await deps.store.markUsagePending(requestId, identity.organizationId, 1, result.steps, "unexpected_multi_step_result", { text: result.text }, result.finishReason === "error" ? 502 : 200);
      return Response.json({ error: "Unexpected multi-step result requires reconciliation" }, { status: 202 });
    }
    const step = result.steps[0];
    let usage;
    try {
      usage = normalizeAiSdkUsage(step.usage, { requireInputBreakdown: pricing.requiresInputBreakdown });
    } catch {
      await deps.store.markUsagePending(requestId, identity.organizationId, 1, step.usage, "provider_usage_missing_or_invalid", { text: result.text }, result.finishReason === "error" ? 502 : 200);
      return Response.json({ error: "Provider usage requires reconciliation" }, { status: 202 });
    }
    await deps.store.completeAttempt({
      requestId, organizationId: identity.organizationId, attemptNumber: 1, usage,
      customerChargeMicrocredits: calculateMicrocredits(usage, pricing.customerRates),
      providerCostMicroUsd: calculateProviderCostMicroUsd(usage, pricing.providerRates),
      sdkResponseId: step.response.id ?? null,
      resultPayload: result.finishReason === "error" ? { error: "Generation failed", finishReason: result.finishReason } : { text: result.text },
      resultHttpStatus: result.finishReason === "error" ? 502 : 200,
    });
    const failed = result.finishReason === "error";
    try {
      const settlement = await deps.store.settleRequest({
        requestId, organizationId: identity.organizationId,
        requestStatus: failed ? "failed_billed" : "succeeded",
      });
      return Response.json(settlement.result, { status: settlement.httpStatus ?? 200 });
    } catch {
      await deps.store.markSettlementPending(requestId, identity.organizationId);
      return Response.json({ status: "settlement_pending", requestId }, { status: 202 });
    }
  };
}
