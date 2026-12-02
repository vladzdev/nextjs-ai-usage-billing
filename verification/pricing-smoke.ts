import {
  aggregateAiSdkUsage,
  calculateMaximumReservation,
  calculateMicrocredits,
  calculateProviderCostMicroUsd,
  formatCredits,
  normalizeAiSdkUsage,
} from './pricing-helpers.js';

function equal<T>(actual: T, expected: T, label: string): void {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${String(expected)}, received ${String(actual)}`);
  }
}

function throws(fn: () => unknown, expectedText: string, label: string): void {
  try {
    fn();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes(expectedText)) {
      throw new Error(`${label}: unexpected error: ${message}`);
    }
    return;
  }
  throw new Error(`${label}: expected an exception`);
}

const usage = {
  uncachedInputTokens: 5_000,
  cachedInputTokens: 0,
  cacheWriteInputTokens: 0,
  outputTokens: 1_000,
};

const customerRates = {
  inputMicrocreditsPerMillion: 2_000_000n,
  cachedInputMicrocreditsPerMillion: 2_000_000n,
  cacheWriteMicrocreditsPerMillion: 2_000_000n,
  outputMicrocreditsPerMillion: 8_000_000n,
};

const providerRates = {
  inputMicroUsdPerMillion: 500_000n,
  cachedInputMicroUsdPerMillion: 100_000n,
  cacheWriteInputMicroUsdPerMillion: 600_000n,
  outputMicroUsdPerMillion: 1_500_000n,
};

equal(formatCredits(18_000n), '0.018', 'credit formatting');
equal(formatCredits(-250_000n), '-0.25', 'negative credit formatting');
equal(calculateMicrocredits(usage, customerRates), 18_000n, 'customer charge');
equal(calculateProviderCostMicroUsd(usage, providerRates), 4_000n, 'provider cost');
equal(calculateMaximumReservation({
  inputTokensUpperBound: 5_000,
  maxOutputTokens: 1_000,
}, {
  ...customerRates,
  cacheWriteMicrocreditsPerMillion: 4_000_000n,
}), 28_000n, 'maximum reservation');

const step1 = {
  inputTokens: 100,
  outputTokens: 20,
  inputTokenDetails: { noCacheTokens: 70, cacheReadTokens: 20, cacheWriteTokens: 10 },
};
const step2 = {
  inputTokens: 50,
  outputTokens: 10,
  inputTokenDetails: { noCacheTokens: 30, cacheReadTokens: 10, cacheWriteTokens: 10 },
};
const normalized = normalizeAiSdkUsage(step1, { requireInputBreakdown: true });
equal(normalized.uncachedInputTokens, 70, 'uncached input normalization');
equal(normalized.cachedInputTokens, 20, 'cached input normalization');
equal(normalized.cacheWriteInputTokens, 10, 'cache-write normalization');

const aggregate = aggregateAiSdkUsage([step1, step2], { requireInputBreakdown: true });
equal(aggregate.uncachedInputTokens, 100, 'aggregate uncached input');
equal(aggregate.cachedInputTokens, 30, 'aggregate cached input');
equal(aggregate.cacheWriteInputTokens, 20, 'aggregate cache-write input');
equal(aggregate.outputTokens, 30, 'aggregate output');

throws(
  () => normalizeAiSdkUsage({ inputTokens: 150, outputTokens: 30 }, { requireInputBreakdown: true }),
  'input-token breakdown required',
  'missing cache breakdown',
);
throws(
  () => aggregateAiSdkUsage([step1, { inputTokens: 1, outputTokens: 1 }], { requireInputBreakdown: true }),
  'input-token breakdown required',
  'multi-step cache breakdown',
);
throws(
  () => calculateMicrocredits({ ...usage, outputTokens: -1 }, customerRates),
  'outputTokens',
  'negative token count',
);
throws(
  () => calculateMicrocredits(usage, { ...customerRates, inputMicrocreditsPerMillion: -1n }),
  'non-negative',
  'negative price rate',
);

console.log(JSON.stringify({
  status: 'passed',
  assertions: 16,
  scenarios: [
    'integer credit formatting',
    'customer token pricing',
    'provider cost pricing',
    'maximum pre-call reservation',
    'provider token normalization',
    'multi-step usage aggregation with category strictness',
    'invalid token and price rejection',
  ],
}, null, 2));