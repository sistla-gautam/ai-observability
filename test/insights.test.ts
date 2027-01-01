import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { alertBudgets, budgetStatus } from '../src/budget.ts';
import { labelPrompts, parseLabels, type Ask } from '../src/labels.ts';
import { buildReport } from '../src/report.ts';
import { createApp } from '../src/server.ts';
import { claudeCode } from '../src/sources/claude-code.ts';
import { Store } from '../src/store.ts';
import { assistant, tempDir, usageOf, writeJsonl } from './helpers.ts';

const at = (time: string) => `2026-12-10T${time}.000Z`;
const typed = (id: string, time: string, content: unknown, over = {}) => ({
  type: 'user', uuid: `u-${id}`, promptId: id, sessionId: 's1', isSidechain: false, timestamp: at(time),
  origin: { kind: 'human' }, message: { content }, ...over,
});
const call = (id: string, command: string) => ({ type: 'tool_use', id, name: 'Bash', input: { command } });
const result = (id: string, over = {}, content = 'error') => ({
  type: 'user', sessionId: 's1', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content }] }, ...over,
});

async function storeOf(records: object[], path = ':memory:') {
  const root = tempDir();
  writeJsonl(join(root, 'p', 's1.jsonl'), records);
  const source = claudeCode(root, () => new Set());
  const store = new Store(path);
  await store.sync(source);
  return { root, source, store };
}

const reportOf = (store: Store, options = {}) => buildReport(usageOf(store), {
  days: 7, project: null, timeZone: 'UTC', now: new Date('2026-12-10T23:00:00Z'), ...options,
});

test('finds prompts, and leaves out what nobody asked for', async () => {
  const { source, root } = await storeOf([
    typed('p1', '10:00:00', [{ type: 'text', text: '<system-reminder>note</system-reminder>\nFix the login' }]),
    assistant('m1', { content: [{ type: 'text', text: 'Shall I?' }] }),
    typed('p2', '10:01:00', 'yes'),
    typed('p3', '10:02:00', '<command-message>go</command-message><command-name>/review</command-name><command-args>all</command-args>'),
    typed('p2', '10:03:00', [{ type: 'text', text: '[Request interrupted by user]' }], { uuid: 'stop' }),
    typed('n1', '10:04:00', 'done', { origin: { kind: 'task-notification' } }),
    typed('n2', '10:05:00', 'meta', { isMeta: true }),
    typed('n3', '10:06:00', 'summary', { isCompactSummary: true }),
    typed('n4', '10:07:00', 'subagent task', { isSidechain: true }),
    typed('p4', '10:08:00', 'from another session', { isMeta: true, origin: { kind: 'peer' } }),
    { type: 'system', subtype: 'compact_boundary', uuid: 'c1', sessionId: 's1', timestamp: at('10:09:00') },
  ]);
  const parsed = await source.parseFile(join(root, 'p', 's1.jsonl'));
  assert.deepEqual(parsed.prompts.map((p) => [p.id, p.text, p.before, p.relayed]), [
    ['p1', 'Fix the login', '', false], ['p2', 'yes', 'Shall I?', false],
    ['p3', '/review all', 'Shall I?', false], ['u-p4', 'from another session', 'Shall I?', true],
  ]);
  assert.deepEqual(parsed.events.map((e) => e.kind), ['interruption', 'compaction']);
});

test('tells failures and refusals apart, and counts only commits that worked', async () => {
  const { store } = await storeOf([
    assistant('m1', { content: [
      call('ok', 'git add . && git commit -m "x"'), call('dir', 'cd /a\ngit -C "/my repo" commit -m x'),
      call('bad', 'git commit -m x'), call('log', 'git log --grep commit; echo git commit'), call('tree', 'git commit-tree x'),
      call('user', 'rm x'), call('old', 'rm x'), call('rule', 'rm x'), call('hook', 'rm x'), call('pr', 'gh pr create --fill'),
    ] }),
    result('bad'),
    result('user', { permissionDecision: { decision: 'reject', source: 'user_reject' } }),
    result('old', {}, "The user doesn't want to proceed with this tool use."),
    result('rule', { permissionDecision: { decision: 'reject', source: 'config' } }),
    result('hook', {}, 'PreToolUse:Bash hook error: no'),
  ]);
  const { tools, sessions, perResult } = reportOf(store);
  assert.deepEqual(tools, [{ name: 'Bash', calls: 10, failed: 1, refusedByUser: 2, refusedByRule: 2 }]);
  assert.deepEqual([sessions[0]!.commits, sessions[0]!.pullRequests, sessions[0]!.outcome], [2, 1, 'commit']);
  assert.equal(perResult[0]!.perCommit, perResult[0]!.cost / 2);
  assert.equal(perResult[0]!.per100Lines, null);
});

test('lists MCP servers by the name people know, used or not', async () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const { store } = await storeOf([
    { type: 'attachment', sessionId: 's1', attachment: {
      type: 'mcp_instructions_delta', addedNames: [id], addedBlocks: ['This connector is named "Todoist", whatever'] } },
    { type: 'attachment', sessionId: 's1', attachment: { type: 'deferred_tools_delta', addedNames: ['mcp__claude_ai_Gmail__send', `mcp__${id}__add`] } },
    assistant('m1', { content: [{ type: 'tool_use', id: 't1', name: `mcp__${id}__add`, input: {} }] }),
  ]);
  assert.deepEqual(reportOf(store).servers, [
    { name: 'Todoist', calls: 1, problems: 0, sessions: 1 }, { name: 'Gmail', calls: 0, problems: 0, sessions: 1 },
  ]);
});

test('cache rewrites after a pause are told apart from new content and compaction', async () => {
  const usage = (read: number, written: number) => ({ usage: {
    input_tokens: 0, cache_read_input_tokens: read, cache_creation_input_tokens: written,
    cache_creation: { ephemeral_1h_input_tokens: written },
  } });
  const { store } = await storeOf([
    assistant('m1', { timestamp: at('08:00:00'), ...usage(0, 1000) }),
    assistant('m2', { timestamp: at('08:01:00'), ...usage(1000, 200) }),
    assistant('m3', { timestamp: at('10:00:00'), ...usage(0, 1500) }),
    assistant('m4', { timestamp: at('10:01:00'), ...usage(500, 1000) }),
    { type: 'system', subtype: 'compact_boundary', uuid: 'c1', sessionId: 's1', timestamp: at('10:02:00') },
    assistant('m5', { timestamp: at('10:03:00'), ...usage(0, 700) }),
  ]);
  const { cache, sessions, growth, busy } = reportOf(store);
  const perToken = cache.cost / 4400;
  const tokens = (cost: number) => Math.round(cost / perToken);
  assert.deepEqual([tokens(cache.newContent), tokens(cache.afterPause), tokens(cache.otherReason)], [2200, 1200, 1000]);
  assert.deepEqual([sessions[0]!.compactions, sessions[0]!.seconds], [1, 7380]);
  assert.deepEqual(growth.map((g) => [g.name, g.requests]), [['1 to 10', 5]]);
  assert.deepEqual([busy[3]!.day, busy[3]!.hours[8], busy[3]!.hours[10]], ['Thu', 2, 3]);
});

test('labels each prompt once, stores no text and splits cost by type', async () => {
  const path = join(tempDir(), 'usage.db');
  const { store, source } = await storeOf([
    typed('p1', '10:00:00', 'why is zebra-secret failing'), assistant('m1', { timestamp: at('10:00:05') }),
    typed('p2', '10:01:00', 'still failing'), assistant('m2', { timestamp: at('10:01:05') }),
  ], path);
  assert.equal(reportOf(store).sessions[0]!.outcome, 'no commit');
  const asked: any[] = [];
  const ask: Ask = async (_, input) => {
    asked.push(JSON.parse(input));
    return { text: '1: question\n2: Bug fix, again\n3: Docs\nnonsense', costUsd: 0.001 };
  };
  assert.equal(await labelPrompts(store, source, ask), 2);
  assert.equal(await labelPrompts(store, source, ask), 0);
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0][1], { n: 2, earlier: 'why is zebra-secret failing', message: 'still failing' });

  const report = reportOf(store);
  assert.deepEqual(report.work.map((w) => [w.label, w.prompts, w.cost > 0]), [['Bug fix', 1, true], ['Question', 1, true]]);
  assert.equal(report.rework.at(-1)!.repeated, 1);
  assert.deepEqual([report.labelling.costUsd, report.labelling.waiting], [0.001, 0]);
  store.close();
  assert.ok(!readFileSync(path).includes('zebra-secret'));
});

test('a session of only questions is not shown as lacking a commit', async () => {
  const { store, source } = await storeOf([typed('p1', '09:00:00', 'how?'), assistant('m1')]);
  await labelPrompts(store, source, async () => ({ text: '1: Question', costUsd: 0 }));
  assert.equal(reportOf(store).sessions[0]!.outcome, 'no work expected');
});

test('labelling skips deleted transcripts and leaves unreadable answers for later', async () => {
  const { store, source, root } = await storeOf([typed('p1', '09:00:00', 'hi')]);
  assert.equal(await labelPrompts(store, source, async () => ({ text: 'Sorry', costUsd: 0 })), 0);
  assert.equal(store.unlabelled('claude-code').size, 1);
  rmSync(root, { recursive: true });
  assert.equal(await labelPrompts(store, source, async () => assert.fail('nothing to ask')), 0);
  assert.equal(parseLabels('1: Dancing\n2. Tests.\n').size, 1);
});

test('a budget is projected, and alerts once at each level until it changes', async () => {
  const { store } = await storeOf([assistant('m1')]);
  const now = new Date('2026-12-10T12:00:00Z');
  const cost = reportOf(store).total.cost;
  store.setBudget('', cost * 1.1);
  store.setBudget('/work/app', cost / 2);
  const [all] = budgetStatus(store.budgets(), store.requests(), 'UTC', now);
  assert.ok(Math.abs(all!.projectedUsd - (cost / 9.5) * 31) < 1e-9);

  const shown: string[] = [];
  const notify = async (title: string) => { shown.push(title); };
  await alertBudgets(store, 'UTC', async () => { throw new Error('no desktop'); }, now);
  await alertBudgets(store, 'UTC', notify, now);
  await alertBudgets(store, 'UTC', notify, now);
  assert.deepEqual(shown, ['AI budget at 80%: All projects', 'AI budget reached: app']);
  store.setBudget('', cost);
  await alertBudgets(store, 'UTC', notify, now);
  assert.equal(shown.at(-1), 'AI budget reached: All projects');
  await alertBudgets(store, 'UTC', notify, new Date('2027-01-10T12:00:00Z'));
  assert.equal(shown.length, 3);
});

test('budgets are set over JSON only, and wrong input is refused', async (t) => {
  const { store } = await storeOf([assistant('m1')]);
  const server = createApp(store);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const put = async (body: string, type = 'application/json', method = 'PUT') =>
    (await fetch(`${base}/api/budget`, { method, body, headers: { 'content-type': type } })).status;
  assert.equal(await put('{"project":"/work/app","monthlyUsd":20}'), 200);
  assert.deepEqual(store.budgets(), [{ project: '/work/app', monthlyUsd: 20 }].map((b) => Object.assign(Object.create(null), b)));
  assert.equal(await put('{"project":"/work/app","monthlyUsd":null}'), 200);
  assert.equal(store.budgets().length, 0);
  assert.equal(await put('{"monthlyUsd":5}', 'text/plain'), 415);
  assert.equal(await put('{"monthlyUsd":5}', 'application/json', 'POST'), 405);
  for (const bad of ['{"monthlyUsd":-1}', '{"monthlyUsd":"5"}', '{"project":"/nope","monthlyUsd":5}', 'x', 'null5']) {
    assert.equal(await put(bad), 400, bad);
  }
  assert.equal((await fetch(`${base}/api/report?compare=nope`)).status, 400);
});

test('compares models, and reports waits from telemetry beside the transcript', async () => {
  const { store } = await storeOf([assistant('m1', { requestId: 'r1' })]);
  const base = {
    sessionId: 's1', timestamp: at('10:00:00'), model: 'claude-opus-5-6', input: 1, cacheWrite5m: 0, cacheWrite1h: 0,
    cacheRead: 0, output: 1, webSearches: 0, fast: false, usOnly: false,
  };
  store.saveTelemetry('claude-code', [
    { ...base, id: 'r1', requestId: 'r1', duration: 4000 }, { ...base, id: 'r2', requestId: 'r2', duration: 9000 },
  ], []);
  const { waits, comparison, week } = reportOf(store, { compare: 'claude-sonnet-5-6' });
  assert.deepEqual(waits, [{ model: 'claude-opus-5-6', requests: 2, typical: 4, slow: 9, slowest: 9 }]);
  assert.ok(comparison!.projects[0]!.other < comparison!.projects[0]!.cost);
  assert.equal(week.current.sessions, 1);
  assert.equal(week.previous.cost, 0);
});
