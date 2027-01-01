import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { projectOf } from '../src/project.ts';
import { claudeCode } from '../src/sources/claude-code.ts';
import { Store } from '../src/store.ts';
import { buildReport } from '../src/report.ts';
import { parseLogs } from '../src/telemetry.ts';
import { zedSessions } from '../src/zed.ts';
import { assistant, tempDir, usageOf, writeJsonl } from './helpers.ts';

test('a response written as several lines counts once and keeps all its tool calls', async () => {
  const root = tempDir();
  const path = join(root, 'p', 's1.jsonl');
  writeJsonl(path, [
    assistant('m1', { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'secret' } }] }),
    assistant('m1', { content: [{ type: 'tool_use', id: 't2', name: 'Read' }] }),
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't2', is_error: true }] } },
    { type: 'user', message: { content: 'plain text' } },
    assistant('synthetic', { model: '<synthetic>' }),
    { type: 'custom-title', sessionId: 's1', customTitle: 'My name' },
    { type: 'ai-title', sessionId: 's1', aiTitle: 'Generated name' },
    '{"type":"assistant","mess',
  ]);
  const parsed = await claudeCode(root).parseFile(path);
  assert.equal(parsed.requests.length, 1);
  const [request] = parsed.requests;
  assert.deepEqual(
    [request!.input, request!.cacheWrite5m, request!.cacheWrite1h, request!.cacheRead, request!.output],
    [10, 100, 200, 1000, 100]);
  assert.deepEqual(parsed.toolCalls.map((t) => [t.name, t.failed]), [['Bash', false], ['Read', true]]);
  assert.equal(parsed.titles.get('s1'), 'My name');
  assert.equal(parsed.skippedLines, 1);
});

test('subagent transcripts belong to the parent session', async () => {
  const root = tempDir();
  writeJsonl(join(root, 'p', 's1', 'subagents', 'agent-abc.jsonl'), [assistant('m1', { isSidechain: true })]);
  const store = new Store(':memory:');
  await store.sync(claudeCode(root));
  assert.deepEqual(store.requests().map((r) => [r.sessionId, r.agentId]), [['s1', 'abc']]);
});

test('sync reads only changed files, counts forks once and outlives deleted transcripts', async () => {
  const root = tempDir();
  const source = claudeCode(root);
  const store = new Store(':memory:');
  writeJsonl(join(root, 'p', 's1.jsonl'), [assistant('m1')]);
  assert.equal((await store.sync(source)).changedFiles, 1);
  assert.equal((await store.sync(source)).changedFiles, 0);

  writeJsonl(join(root, 'p', 's2.jsonl'), [assistant('m1', { sessionId: 's2' }), assistant('m2', { sessionId: 's2' })]);
  assert.equal((await store.sync(source)).changedFiles, 1);
  assert.deepEqual(store.requests().map((r) => [r.id, r.sessionId]).sort(), [['m1', 's1'], ['m2', 's2']]);

  rmSync(root, { recursive: true });
  assert.equal((await store.sync(source)).files, 0);
  assert.equal(store.requests().length, 2);
});

test('work in a subfolder or linked worktree counts towards the repository', () => {
  const root = tempDir();
  const repo = join(root, 'repo');
  mkdirSync(join(repo, '.git'), { recursive: true });
  mkdirSync(join(repo, 'apps', 'web'), { recursive: true });
  const worktree = join(root, 'worktree');
  mkdirSync(worktree);
  writeFileSync(join(worktree, '.git'), `gitdir: ${repo}/.git/worktrees/worktree\n`);
  assert.equal(projectOf(join(repo, 'apps', 'web')), repo);
  assert.equal(projectOf(worktree), repo);
  assert.equal(projectOf('/no/such/folder'), '/no/such/folder');
});

test('cost is split by app, with Zed told apart by its own thread list', async () => {
  const root = tempDir();
  const zedDb = join(root, 'zed.sqlite');
  const zed = new DatabaseSync(zedDb);
  zed.exec("CREATE TABLE sidebar_threads (session_id TEXT, agent_id TEXT); INSERT INTO sidebar_threads VALUES ('z', 'claude-acp'), ('c', 'codex-acp'), (NULL, 'claude-acp')");
  zed.close();
  const session = (id: string, entrypoint?: string) => assistant(`m-${id}`, { sessionId: id, entrypoint });
  writeJsonl(join(root, 'p', 'all.jsonl'), [
    session('z', 'sdk-ts'), session('s', 'sdk-ts'), session('v', 'claude-vscode'), session('d', 'claude-desktop'),
    session('t', 'cli'), session('n', 'something-new'), session('o'),
  ]);
  const store = new Store(':memory:');
  await store.sync(claudeCode(root, () => zedSessions(zedDb)));
  store.saveTelemetry('claude-code', parseLogs({ resourceLogs: [{ scopeLogs: [{ logRecords: [{ attributes: [
    ['event.name', 'api_request'], ['event.timestamp', '2026-12-10T10:00:00.000Z'], ['session.id', 'z'],
    ['request_id', 'req_bg'], ['model', 'claude-haiku-5-5'],
  ].map(([key, stringValue]) => ({ key, value: { stringValue } })) }] }] }] }), []);

  assert.equal(store.requests().find((r) => r.background)?.app, 'Zed');
  const { apps } = buildReport(usageOf(store), { days: null, project: null, timeZone: 'UTC' });
  assert.deepEqual(apps.map((a) => a.name).sort(),
    ['Agent SDK', 'Claude app', 'Command line', 'Unknown app', 'VS Code', 'Zed', 'something-new']);
});

test('a missing or changed Zed database does not stop an import', () => {
  const root = tempDir();
  assert.equal(zedSessions(join(root, 'none.sqlite')).size, 0);
  const path = join(root, 'changed.sqlite');
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE other (id TEXT)');
  db.close();
  assert.equal(zedSessions(path).size, 0);
});
