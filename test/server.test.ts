import assert from 'node:assert/strict';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { buildReport } from '../src/report.ts';
import { createApp } from '../src/server.ts';
import { claudeCode } from '../src/sources/claude-code.ts';
import { Store } from '../src/store.ts';
import { assistant, tempDir, usageOf, writeJsonl } from './helpers.ts';

async function sampleStore(): Promise<Store> {
  const root = tempDir();
  writeJsonl(join(root, 'p', 's1.jsonl'), [
    // 19:30 UTC on the 9th is already the 10th in India.
    assistant('m1', { timestamp: '2026-12-09T19:30:00.000Z', content: [{ type: 'tool_use', id: 't1', name: 'Bash' }] }),
    assistant('m2', { model: 'claude-next-9' }),
    assistant('m3', { cwd: '/work/other', sessionId: 's2', timestamp: '2026-12-01T10:00:00.000Z' }),
  ]);
  const store = new Store(':memory:');
  await store.sync(claudeCode(root));
  return store;
}

async function listen(t: TestContext, password?: string): Promise<number> {
  const server = createApp(await sampleStore(), password);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return (server.address() as AddressInfo).port;
}

test('report buckets days in the reader\'s time zone and applies both filters', async () => {
  const store = await sampleStore();
  const report = (options: object) => buildReport(usageOf(store), {
    days: 2, project: null, timeZone: 'Asia/Kolkata', now: new Date('2026-12-10T12:00:00Z'), ...options,
  });
  const india = report({});
  assert.deepEqual(india.daily.map((d) => [d.day, d.cost > 0]), [['2026-12-09', false], ['2026-12-10', true]]);
  assert.deepEqual(report({ timeZone: 'UTC' }).daily.map((d) => d.cost > 0), [true, false]);
  assert.equal(india.total.requests, 2);
  assert.equal(india.total.unpricedRequests, 1);
  assert.deepEqual(india.tools, [{ name: 'Bash', calls: 1, failed: 0, refusedByUser: 0, refusedByRule: 0 }]);

  const all = report({ days: null });
  assert.equal(all.daily.length, 10);
  assert.equal(all.total.sessions, 2);
  const other = report({ days: null, project: '/work/other' });
  assert.equal(other.total.requests, 1);
  assert.equal(other.tools.length, 0);
  assert.equal(other.allProjects.length, 2);
});

test('an empty database still gives a report', () => {
  const report = buildReport({ requests: [], toolCalls: [], metrics: [], prompts: [], events: [], servers: [], budgets: [], labelling: { on: false, costUsd: 0 } }, { days: null, project: null, timeZone: 'UTC' });
  assert.equal(report.total.cost, 0);
  assert.equal(report.daily.length, 1);
});

test('without a password only local host names are served', async (t) => {
  const port = await listen(t);
  assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 200);
  const status = await new Promise((resolve, reject) =>
    request({ port, host: '127.0.0.1', path: '/api/report', headers: { host: 'evil.example' } }, (r) => {
      r.resume();
      resolve(r.statusCode);
    }).on('error', reject).end());
  assert.equal(status, 403);
});

test('with a password every path needs it', async (t) => {
  const url = `http://127.0.0.1:${await listen(t, 'pa:ss')}`;
  const auth = (text: string) => ({ headers: { authorization: `Basic ${btoa(text)}` } });
  assert.equal((await fetch(`${url}/`)).status, 401);
  assert.equal((await fetch(`${url}/api/report`, auth('me:wrong'))).status, 401);
  assert.equal((await fetch(`${url}/api/report`, auth('me:pa:ss'))).status, 200);
});

test('rejects bad input and unknown paths', async (t) => {
  const url = `http://127.0.0.1:${await listen(t)}`;
  assert.equal((await fetch(`${url}/api/report?days=0`)).status, 400);
  assert.equal((await fetch(`${url}/api/report?tz=Nowhere`)).status, 400);
  assert.equal((await fetch(`${url}/../package.json`)).status, 404);
  assert.equal((await fetch(`${url}/`, { method: 'POST' })).status, 405);
});
