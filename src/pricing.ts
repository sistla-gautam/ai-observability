import type { Usage } from './types.ts';

/**
 * Anthropic API list prices in USD per million tokens.
 * Source: https://platform.claude.com/docs/en/about-claude/pricing (checked 2026-12-30)
 *
 * When a price changes, append an entry with its `from` date. Never edit an
 * old entry: past requests keep the price that applied when they were made.
 */
interface Price {
  /** First UTC day this price applies. */
  from: string;
  input: number;
  output: number;
  /** Cache read price as a fraction of the input price. */
  cacheRead: number;
  /** Fast mode multiplier. Absent when the model has no fast mode. */
  fast?: number;
  /** Prices for requests whose whole prompt is longer than `over` tokens. */
  long?: { over: number; input: number; output: number };
}

const START = '2025-01-01';
const flat = (input: number, output: number, cacheRead = 0.1, fast?: number): Price[] => [
  { from: START, input, output, cacheRead, ...(fast ? { fast } : {}) },
];

const PRICES: Record<string, Price[]> = {
  'claude-fable-5-2': flat(8, 40, 0.025, 2),
  'claude-fable-5-1': flat(10, 50, 0.025),
  'claude-fable-5': flat(10, 50),
  'claude-opus-5-6': flat(4, 20, 0.05, 2),
  'claude-opus-5-5': flat(4, 20, 0.05, 2),
  'claude-opus-5': flat(5, 25, 0.1, 2),
  'claude-opus-4-8': flat(5, 25),
  'claude-opus-4-7': flat(5, 25),
  'claude-opus-4-6': flat(5, 25),
  'claude-opus-4-5': flat(5, 25),
  'claude-opus-4-1': flat(15, 75),
  'claude-sonnet-5-6': flat(2, 10, 0.05),
  'claude-sonnet-5-5': flat(2, 10, 0.05),
  'claude-sonnet-5': flat(2, 10),
  'claude-sonnet-4-6': flat(3, 15),
  'claude-sonnet-4-5': flat(3, 15),
  'claude-haiku-5-5': [
    { from: START, input: 0.1, output: 0.5, cacheRead: 0.1, long: { over: 100_000, input: 0.5, output: 2.5 } },
  ],
  'claude-haiku-4-5': flat(1, 5),
};

/** Changes whenever a price does, so stored costs can be worked out again. */
export const PRICE_LIST = JSON.stringify(PRICES);

/** Models with a known price. */
export const MODELS = Object.keys(PRICES);

/** True when the model can be billed in fast mode. */
export const hasFastMode = (model: string) => Boolean(PRICES[model]?.at(-1)?.fast);

const CACHE_WRITE_5M = 1.25;
const CACHE_WRITE_1H = 2;
const US_ONLY = 1.1;
const WEB_SEARCH_USD = 0.01;

export interface Cost {
  input: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
  webSearch: number;
  total: number;
  /** What the same request would have cost with no prompt caching. */
  withoutCache: number;
}

/** Drops a context-window or snapshot-date suffix: `claude-haiku-4-5-20251001` -> `claude-haiku-4-5`. */
export function normalizeModel(model: string): string {
  return model.replace(/\[.*\]$/, '').replace(/-\d{8}$/, '');
}

/** Returns null when no list price is known, so callers can report it instead of counting zero. */
export function costOf(
  request: Usage & { model: string; timestamp: string; fast: boolean; usOnly: boolean },
): Cost | null {
  const day = request.timestamp.slice(0, 10);
  const price = PRICES[normalizeModel(request.model)]?.findLast((p) => p.from <= day);
  if (!price || (request.fast && !price.fast)) return null;

  const promptTokens = request.input + request.cacheWrite5m + request.cacheWrite1h + request.cacheRead;
  const base = price.long && promptTokens > price.long.over ? price.long : price;
  const multiplier = (request.fast ? price.fast! : 1) * (request.usOnly ? US_ONLY : 1);
  const inputRate = (base.input * multiplier) / 1e6;
  const outputRate = (base.output * multiplier) / 1e6;

  const input = request.input * inputRate;
  const cacheWrite =
    (request.cacheWrite5m * CACHE_WRITE_5M + request.cacheWrite1h * CACHE_WRITE_1H) * inputRate;
  const cacheRead = request.cacheRead * price.cacheRead * inputRate;
  const output = request.output * outputRate;
  const webSearch = request.webSearches * WEB_SEARCH_USD;
  return {
    input,
    cacheWrite,
    cacheRead,
    output,
    webSearch,
    total: input + cacheWrite + cacheRead + output + webSearch,
    withoutCache: promptTokens * inputRate + output + webSearch,
  };
}
