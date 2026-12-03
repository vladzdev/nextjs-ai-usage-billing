const MICROCREDITS_PER_CREDIT = 1_000_000n;

export function formatCredits(amount: bigint): string {
  const sign = amount < 0n ? "-" : "";
  const absolute = amount < 0n ? -amount : amount;
  const whole = absolute / MICROCREDITS_PER_CREDIT;
  const fraction = (absolute % MICROCREDITS_PER_CREDIT)
    .toString()
    .padStart(6, "0")
    .replace(/0+$/, "");

  return fraction ? `${sign}${whole}.${fraction}` : `${sign}${whole}`;
}

const TOKEN_DENOMINATOR = 1_000_000n;

export type TokenUsage = {
  uncachedInputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
};

export type CreditRates = {
  inputMicrocreditsPerMillion: bigint;
  cachedInputMicrocreditsPerMillion: bigint;
  cacheWriteMicrocreditsPerMillion: bigint;
  outputMicrocreditsPerMillion: bigint;
};

function ceilDiv(numerator: bigint, denominator: bigint): bigint {
  if (numerator < 0n || denominator <= 0n) {
    throw new RangeError("Expected a non-negative numerator and positive denominator");
  }

  return (numerator + denominator - 1n) / denominator;
}

function assertTokenCount(value: number, field: string): bigint {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${field} must be a non-negative safe integer`);
  }

  return BigInt(value);
}

export function calculateMicrocredits(
  usage: TokenUsage,
  rates: CreditRates,
): bigint {
  if (Object.values(rates).some((rate) => rate < 0n)) {
    throw new RangeError("Credit rates must be non-negative");
  }

  const uncached = assertTokenCount(usage.uncachedInputTokens, "uncachedInputTokens");
  const cached = assertTokenCount(usage.cachedInputTokens, "cachedInputTokens");
  const cacheWrite = assertTokenCount(usage.cacheWriteInputTokens, "cacheWriteInputTokens");
  const output = assertTokenCount(usage.outputTokens, "outputTokens");

  const numerator =
    uncached * rates.inputMicrocreditsPerMillion +
    cached * rates.cachedInputMicrocreditsPerMillion +
    cacheWrite * rates.cacheWriteMicrocreditsPerMillion +
    output * rates.outputMicrocreditsPerMillion;

  return ceilDiv(numerator, TOKEN_DENOMINATOR);
}

export type ReservationBounds = {
  inputTokensUpperBound: number;
  maxOutputTokens: number;
};

function maxBigInt(values: bigint[]): bigint {
  if (values.length === 0) throw new Error("At least one rate is required");
  return values.reduce((max, value) => value > max ? value : max);
}

export function calculateMaximumReservation(
  bounds: ReservationBounds,
  rates: CreditRates,
): bigint {
  const input = assertTokenCount(bounds.inputTokensUpperBound, "inputTokensUpperBound");
  const output = assertTokenCount(bounds.maxOutputTokens, "maxOutputTokens");

  if (Object.values(rates).some((rate) => rate < 0n)) {
    throw new RangeError("Credit rates must be non-negative");
  }

  // Before execution we cannot know which input tokens will be cached or
  // written to cache, so reserve at the most expensive allowed input rate.
  const worstInputRate = maxBigInt([
    rates.inputMicrocreditsPerMillion,
    rates.cachedInputMicrocreditsPerMillion,
    rates.cacheWriteMicrocreditsPerMillion,
  ]);

  const tokenReserve = ceilDiv(
    input * worstInputRate + output * rates.outputMicrocreditsPerMillion,
    TOKEN_DENOMINATOR,
  );

  return tokenReserve;
}

export type ProviderCostRates = {
  inputMicroUsdPerMillion: bigint;
  cachedInputMicroUsdPerMillion: bigint;
  cacheWriteInputMicroUsdPerMillion: bigint;
  outputMicroUsdPerMillion: bigint;
};

export function calculateProviderCostMicroUsd(
  usage: TokenUsage,
  rates: ProviderCostRates,
): bigint {
  const uncached = assertTokenCount(usage.uncachedInputTokens, "uncachedInputTokens");
  const cached = assertTokenCount(usage.cachedInputTokens, "cachedInputTokens");
  const cacheWrite = assertTokenCount(usage.cacheWriteInputTokens, "cacheWriteInputTokens");
  const output = assertTokenCount(usage.outputTokens, "outputTokens");

  if (Object.values(rates).some((rate) => rate < 0n)) {
    throw new RangeError("Provider rates must be non-negative");
  }

  const numerator =
    uncached * rates.inputMicroUsdPerMillion +
    cached * rates.cachedInputMicroUsdPerMillion +
    cacheWrite * rates.cacheWriteInputMicroUsdPerMillion +
    output * rates.outputMicroUsdPerMillion;

  return ceilDiv(numerator, TOKEN_DENOMINATOR);
}

export type NormalizedUsage = {
  uncachedInputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
  rawProviderUsage: unknown;
};

type AiSdkUsage = {
  inputTokens?: number;
  outputTokens?: number;
  inputTokenDetails?: {
    noCacheTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  };
};

export function normalizeAiSdkUsage(
  usage: AiSdkUsage,
  options: { requireInputBreakdown?: boolean } = {},
): NormalizedUsage {
  const inputTotal = usage.inputTokens;
  const outputTotal = usage.outputTokens;
  const details = usage.inputTokenDetails;

  // Some providers do not expose cache-read/cache-write dimensions. If the
  // configured price card depends on those dimensions, missing detail must
  // become a reconciliation case rather than an assumed uncached-input bill.
  if (
    options.requireInputBreakdown &&
    (details?.noCacheTokens === undefined ||
      details.cacheReadTokens === undefined ||
      details.cacheWriteTokens === undefined)
  ) {
    throw new Error("Provider did not return the input-token breakdown required by this price card");
  }

  if (
    inputTotal === undefined || !Number.isSafeInteger(inputTotal) || inputTotal < 0 ||
    outputTotal === undefined || !Number.isSafeInteger(outputTotal) || outputTotal < 0
  ) {
    throw new Error("Provider usage is missing or invalid; do not settle as zero");
  }

  const cached = details?.cacheReadTokens ?? 0;
  const cacheWrite = details?.cacheWriteTokens ?? 0;
  const uncached = details?.noCacheTokens ??
    Math.max(0, inputTotal - cached - cacheWrite);

  for (const [field, value] of Object.entries({ cached, cacheWrite, uncached })) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`Invalid ${field} token count`);
    }
  }
  if (cached + cacheWrite + uncached !== inputTotal) {
    throw new Error("Input token breakdown does not match the provider total");
  }

  return {
    uncachedInputTokens: uncached,
    cachedInputTokens: cached,
    cacheWriteInputTokens: cacheWrite,
    outputTokens: outputTotal,
    rawProviderUsage: usage,
  };
}

function sumSafeTokenCounts(values: number[]): number {
  return values.reduce((sum, value) => {
    const next = sum + value;
    if (!Number.isSafeInteger(next)) {
      throw new RangeError("Aggregated token usage exceeds the safe integer range");
    }
    return next;
  }, 0);
}

export function aggregateAiSdkUsage(
  steps: AiSdkUsage[],
  options: { requireInputBreakdown?: boolean } = {},
): NormalizedUsage {
  if (steps.length === 0) {
    throw new Error("Cannot aggregate usage without at least one completed provider step");
  }

  const normalized = steps.map((step) => normalizeAiSdkUsage(step, options));

  return {
    uncachedInputTokens: sumSafeTokenCounts(normalized.map((item) => item.uncachedInputTokens)),
    cachedInputTokens: sumSafeTokenCounts(normalized.map((item) => item.cachedInputTokens)),
    cacheWriteInputTokens: sumSafeTokenCounts(normalized.map((item) => item.cacheWriteInputTokens)),
    outputTokens: sumSafeTokenCounts(normalized.map((item) => item.outputTokens)),
    rawProviderUsage: steps,
  };
}