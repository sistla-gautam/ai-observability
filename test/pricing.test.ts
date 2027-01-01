import assert from 'node:assert/strict';
import { test } from 'node:test';
import { costOf, normalizeModel } from '../src/pricing.ts';

const request = {
  model: 'claude-opus-5-6', timestamp: '2026-12-10T10:00:00.000Z', fast: false, usOnly: false,
  input: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0, webSearches: 0,
};
const near = (actual: number | undefined, expected: number) =>
  assert.ok(Math.abs(actual! - expected) < 1e-9, `${actual} is not ${expected}`);

test('adds up every token type in one request', () => {
  near(costOf({ ...request, input: 1000, output: 10_000, cacheRead: 1_000_000, cacheWrite1h: 50_000 })?.total, 0.804);
});

test('prices each token type', () => {
  const million = 1e6;
  near(costOf({ ...request, input: million })?.total, 4);
  near(costOf({ ...request, cacheWrite5m: million })?.total, 5);
  near(costOf({ ...request, cacheWrite1h: million })?.total, 8);
  near(costOf({ ...request, cacheRead: million })?.total, 0.2);
  near(costOf({ ...request, cacheRead: million })?.withoutCache, 4);
  near(costOf({ ...request, output: million })?.total, 20);
  near(costOf({ ...request, webSearches: 3 })?.total, 0.03);
});

test('applies fast mode and US-only multipliers', () => {
  near(costOf({ ...request, output: 1e6, fast: true })?.total, 40);
  near(costOf({ ...request, output: 1e6, usOnly: true })?.total, 22);
});

test('Haiku 5.5 costs more once the whole prompt, cache included, passes 100,000 tokens', () => {
  const haiku = { ...request, model: 'claude-haiku-5-5', output: 1e6 };
  near(costOf({ ...haiku, cacheRead: 100_000 })?.output, 0.5);
  near(costOf({ ...haiku, cacheRead: 100_000, input: 1 })?.output, 2.5);
});

test('unknown prices are null, not zero', () => {
  assert.equal(costOf({ ...request, model: 'claude-next-9' }), null);
  assert.equal(costOf({ ...request, model: 'claude-sonnet-5-6', fast: true }), null);
});

test('ignores snapshot dates and context-window suffixes', () => {
  assert.equal(normalizeModel('claude-haiku-4-5-20251001'), 'claude-haiku-4-5');
  assert.equal(normalizeModel('claude-opus-5-6[1m]'), 'claude-opus-5-6');
});
