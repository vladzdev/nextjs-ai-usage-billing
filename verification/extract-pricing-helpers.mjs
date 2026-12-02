import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const articlePath = join(here, '..', 'article.md');
const article = await readFile(articlePath, 'utf8');
const blocks = [...article.matchAll(/```ts\s*\n([\s\S]*?)\n```/g)].map((match) => match[1]);

const required = [
  ['credit formatter', 'const MICROCREDITS_PER_CREDIT ='],
  ['customer pricing and token arithmetic', 'export type TokenUsage ='],
  ['maximum reservation calculation', 'export type ReservationBounds ='],
  ['provider cost calculation', 'export type ProviderCostRates ='],
  ['usage normalization types', 'export type NormalizedUsage ='],
  ['usage normalization and aggregation', 'type AiSdkUsage ='],
];

const selected = required.map(([label, marker]) => {
  const block = blocks.find((candidate) => candidate.includes(marker));
  if (!block) throw new Error(`Could not find article code block for ${label}`);
  return block;
});

const output = `${selected.join('\n\n')}\n`;
await writeFile(join(here, 'pricing-helpers.ts'), output);
process.stdout.write(`Extracted ${selected.length} authoritative helper blocks from the article.\n`);