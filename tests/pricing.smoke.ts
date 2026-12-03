import {
  aggregateAiSdkUsage,
  calculateMaximumReservation,
  calculateMicrocredits,
  calculateProviderCostMicroUsd,
  formatCredits,
  normalizeAiSdkUsage,
} from '../src/index.js';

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


const attempt1Rates = { ...customerRates };
const attempt2Rates = {
  ...customerRates,
  inputMicrocreditsPerMillion: 4_000_000n,
  cachedInputMicrocreditsPerMillion: 1_000_000n,
  cacheWriteMicrocreditsPerMillion: 6_000_000n,
  outputMicrocreditsPerMillion: 10_000_000n,
};
const attempt1Charge = calculateMicrocredits(
  normalizeAiSdkUsage(step1, { requireInputBreakdown: true }),
  attempt1Rates,
);
const attempt2Charge = calculateMicrocredits(
  normalizeAiSdkUsage(step2, { requireInputBreakdown: true }),
  attempt2Rates,
);
equal(attempt1Charge, 360n, 'first step captured pricing snapshot');
equal(attempt2Charge, 290n, 'second step captured pricing snapshot');
equal(attempt1Charge + attempt2Charge, 650n, 'multi-step charge with different rate snapshots');

const oneTokenUsage = {
  uncachedInputTokens: 1,
  cachedInputTokens: 0,
  cacheWriteInputTokens: 0,
  outputTokens: 0,
};
const subMicrocreditRates = {
  inputMicrocreditsPerMillion: 1n,
  cachedInputMicrocreditsPerMillion: 1n,
  cacheWriteInputMicrocreditsPerMillion: 1n,
  outputMicrocreditsPerMillion: 1n,
};
const oneAttemptRoundedCharge = calculateMicrocredits(oneTokenUsage, subMicrocreditRates);
equal(oneAttemptRoundedCharge, 1n, 'ceiling rounding for a small provider attempt');
equal(oneAttemptRoundedCharge + oneAttemptRoundedCharge, 2n, 'round each attempt before summing the logical request');

throws(
  () => aggregateAiSdkUsage([]),
  'without at least one completed provider step',
  'empty step aggregation',
);
throws(
  () => aggregateAiSdkUsage([
    {
      inputTokens: Number.MAX_SAFE_INTEGER,
      outputTokens: 0,
      inputTokenDetails: {
        noCacheTokens: Number.MAX_SAFE_INTEGER,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
    },
    {
      inputTokens: 1,
      outputTokens: 0,
      inputTokenDetails: {
        noCacheTokens: 1,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
    },
  ], { requireInputBreakdown: true }),
  'exceeds the safe integer range',
  'aggregate token overflow',
);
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
  assertions: 23,
  scenarios: [
    'integer credit formatting',
    'customer token pricing',
    'provider cost pricing',
    'maximum pre-call reservation',
    'provider token normalization',
    'multi-step usage aggregation with category strictness',
    'per-step price snapshots and attempt-level ceiling rounding',
    'empty provider usage rejected rather than settled as zero',
    'aggregate token counter overflow rejected',
    'invalid token and price rejection',
  ],
}, null, 2));