import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { buildReport } from '../src/report.ts';
import { createApp } from '../src/server.ts';
import { claudeCode } from '../src/sources/claude-code.ts';
import { Store } from '../src/store.ts';
import { parseLogs, parseMetrics } from '../src/telemetry.ts';
import { assistant, tempDir, usageOf, writeJsonl } from './helpers.ts';

const attributes = (values: Record<string, string | number>) =>
  Object.entries(values).map(([key, value]) => ({
    key, value: typeof value === 'number' ? { intValue: value } : { stringValue: value },
  }));

const logs = (...events: Record<string, string | number>[]) => ({
  resourceLogs: [{ scopeLogs: [{ logRecords: events.map((e) => ({ attributes: attributes(e) })) }] }],
});

const apiRequest = (id: string, over = {}) => ({
  'event.name': 'api_request', 'event.timestamp': '2026-12-10T10:00:00.000Z', 'session.id': 's1', request_id: id,
  model: 'claude-haiku-5-5', input_tokens: '1000', output_tokens: 10, cache_read_tokens: 0,
  cache_creation_tokens: 300, cache_creation_1h_tokens: 200, ...over,
});

const NANOS = 1_796_896_800_000_000_000n; // 2026-12-10T10:00:00Z
const metrics = (name: string, points: [value: number, attributes: Record<string, string>][], temporality = 1) => ({
  resourceMetrics: [{ scopeMetrics: [{ metrics: [{
    name: `claude_code.${name}`,
    sum: {
      aggregationTemporality: temporality,
      dataPoints: points.map(([value, a]) => ({
        asDouble: value, startTimeUnixNano: String(NANOS), timeUnixNano: String(NANOS + 60_000_000_000n),
        attributes: attributes({ 'session.id': 's1', ...a }),
      })),
    },
  }] }] }],
});

async function storeWithTranscript(): Promise<Store> {
  const root = tempDir();
  writeJsonl(join(root, 'p', 's1.jsonl'), [assistant('m1', { requestId: 'req_1' })]);
  const store = new Store(':memory:');
  await store.sync(claudeCode(root));
  return store;
}

test('a request in both telemetry and a transcript counts once, whichever arrives first', async () => {
  const store = await storeWithTranscript();
  const exported = parseLogs(logs(apiRequest('req_1'), apiRequest('req_2'), { 'event.name': 'user_prompt' }));
  store.saveTelemetry('claude-code', exported, []);
  store.saveTelemetry('claude-code', exported, []);
  assert.deepEqual(
    store.requests().map((r) => [r.requestId, r.background, r.project]).sort(),
    [['req_1', false, '/work/app'], ['req_2', true, '/work/app']]);

  const early = new Store(':memory:');
  early.saveTelemetry('claude-code', exported, []);
  assert.deepEqual(early.requests().map((r) => r.project), ['Unknown project', 'Unknown project']);
  const root = tempDir();
  writeJsonl(join(root, 'p', 's1.jsonl'), [assistant('m1', { requestId: 'req_1' })]);
  await early.sync(claudeCode(root));
  assert.equal(early.requests().length, 2);
});

test('reads token counts sent as numbers or strings', () => {
  const [request] = parseLogs(logs(apiRequest('req_2')));
  assert.deepEqual([request!.input, request!.output, request!.cacheWrite5m, request!.cacheWrite1h], [1000, 10, 100, 200]);
});

test('activity adds up, ignores retries and keeps your decisions apart from automatic ones', async () => {
  const store = await storeWithTranscript();
  const lines = parseMetrics(metrics('lines_of_code.count', [
    [5, { type: 'added', model: 'a' }], [7, { type: 'added', model: 'b' }], [2, { type: 'removed', model: 'a' }],
  ]));
  store.saveTelemetry('claude-code', [], lines);
  store.saveTelemetry('claude-code', [], lines);
  store.saveTelemetry('claude-code', [], parseMetrics(metrics('code_edit_tool.decision', [
    [3, { decision: 'accept', source: 'config' }], [1, { decision: 'accept', source: 'user_temporary' }],
    [1, { decision: 'reject', source: 'user_reject' }],
  ])));
  const report = (project: string | null) => buildReport(usageOf(store), {
    days: 1, project, timeZone: 'UTC', now: new Date('2026-12-10T12:00:00Z'),
  }).activity!;
  const all = report(null);
  assert.deepEqual([all.linesAdded, all.linesRemoved], [12, 2]);
  assert.deepEqual([all.editsAccepted, all.editsRejected, all.editsAutomatic], [1, 1, 3]);
  assert.equal(report('/work/app').linesAdded, 12);
  assert.equal(report('/work/other').linesAdded, 0);
});

test('activity is null before any telemetry', async () => {
  const store = await storeWithTranscript();
  assert.equal(buildReport(usageOf(store), { days: null, project: null, timeZone: 'UTC' }).activity, null);
});

test('the server takes JSON exports only and explains what it cannot read', async (t) => {
  const store = new Store(':memory:');
  const server = createApp(store);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (path: string, body: string, type = 'application/json') =>
    (await fetch(url + path, { method: 'POST', body, headers: { 'content-type': type } })).status;

  assert.equal(await post('/v1/logs', JSON.stringify(logs(apiRequest('req_9')))), 200);
  assert.equal(store.requests().length, 1);
  assert.equal(await post('/v1/logs', '{}', 'text/plain'), 415);
  assert.equal(await post('/v1/logs', 'not json'), 400);
  assert.equal(await post('/v1/metrics', JSON.stringify(metrics('commit.count', [[1, {}]], 2))), 400);
  assert.equal(await post('/v1/logs', 'x'.repeat(11 * 1024 * 1024)), 413);
  assert.equal((await fetch(`${url}/v1/logs`)).status, 405);
});

test('a database made before telemetry is upgraded and keeps its rows', async () => {
  const path = join(tempDir(), 'usage.db');
  const old = new DatabaseSync(path);
  old.exec(`
    CREATE TABLE files (source TEXT NOT NULL, path TEXT NOT NULL, size INTEGER NOT NULL, mtime REAL NOT NULL, PRIMARY KEY (source, path)) STRICT;
    CREATE TABLE requests (
      source TEXT NOT NULL, id TEXT NOT NULL, session_id TEXT NOT NULL, agent_id TEXT,
      timestamp TEXT NOT NULL, model TEXT NOT NULL, project TEXT NOT NULL,
      input INTEGER NOT NULL, cache_write_5m INTEGER NOT NULL, cache_write_1h INTEGER NOT NULL,
      cache_read INTEGER NOT NULL, output INTEGER NOT NULL, web_searches INTEGER NOT NULL,
      fast INTEGER NOT NULL, us_only INTEGER NOT NULL, PRIMARY KEY (source, id)) STRICT;
    INSERT INTO files VALUES ('claude-code', '/gone.jsonl', 1, 1);
    INSERT INTO requests VALUES ('claude-code', 'm0', 's0', NULL, '2026-12-01T00:00:00.000Z', 'claude-opus-5-6', '/work/app', 1, 0, 0, 0, 1, 0, 0, 0);`);
  old.close();
  const store = new Store(path);
  assert.deepEqual(store.requests().map((r) => [r.id, r.requestId, r.background]), [['m0', null, false]]);
  const root = tempDir();
  writeJsonl(join(root, 'p', 's1.jsonl'), [assistant('m1', { requestId: 'req_1' })]);
  await store.sync(claudeCode(root));
  assert.equal(store.requests().length, 2);
  store.close();
  new Store(path).close();
});
