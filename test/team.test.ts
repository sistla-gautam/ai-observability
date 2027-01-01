import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type RequestListener, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { costOf } from '../src/pricing.ts';
import { fetchCharges } from '../src/team/charges.ts';
import { checkAccounts } from '../src/team/checks.ts';
import { ConfigError, parseConfig, readConfig } from '../src/team/config.ts';
import { Google } from '../src/team/google.ts';
import { readLogs } from '../src/team/ingest.ts';
import { buildTeamReport } from '../src/team/report.ts';
import { createTeamApp } from '../src/team/server.ts';
import { TeamStore } from '../src/team/store.ts';
import { tempDir } from './helpers.ts';

const CLI = fileURLToPath(new URL('../cli/aiobs.mjs', import.meta.url));
const raw = (over = {}) => ({
  publicUrl: 'http://127.0.0.1:1', timeZone: 'Asia/Kolkata', admins: ['Boss@acme.com'],
  google: { clientId: 'client', clientSecret: 'secret', domain: 'acme.com' }, ...over,
});
const DAY = 86_400_000;

async function serve(t: TestContext, handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const bodyOf = async (request: IncomingMessage) => {
  let text = '';
  for await (const chunk of request) text += chunk;
  return text;
};
const reply = (response: ServerResponse, body: unknown, status = 200) =>
  response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));

/** A company server with a stand-in for Google. `claims` changes what Google says about the next sign-in. */
async function company(t: TestContext) {
  const fake = { claims: {} as Record<string, unknown>, refresh: { status: 200, body: {} as object }, nonce: '', forms: [] as URLSearchParams[] };
  const googleUrl = await serve(t, async (request, response) => {
    const form = new URLSearchParams(await bodyOf(request));
    fake.forms.push(form);
    if (form.get('grant_type') === 'refresh_token') return reply(response, fake.refresh.body, fake.refresh.status);
    const email = form.get('code')!;
    const claims = {
      iss: 'https://accounts.google.com', aud: 'client', exp: Date.now() / 1000 + 60, nonce: fake.nonce,
      sub: `sub-${email}`, email, name: email.split('@')[0], email_verified: true, hd: 'acme.com', ...fake.claims,
    };
    reply(response, { id_token: `x.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.x`, refresh_token: `refresh-${email}` });
  });
  let handler: RequestListener = () => {};
  const url = await serve(t, (request, response) => handler(request, response));
  const config = parseConfig(raw({ publicUrl: url }), tempDir());
  const store = new TeamStore(config);
  const google = new Google(config, { authorize: `${googleUrl}/auth`, token: `${googleUrl}/token`, issuers: ['https://accounts.google.com'] });
  handler = createTeamApp(store, config, google).listeners('request')[0] as RequestListener;

  /** Signs in through the real redirects. Returns the session cookie, and where the browser ends up. */
  const signIn = async (email: string, code = '') => {
    const begin = await fetch(`${url}/auth/google?code=${code}`, { redirect: 'manual' });
    const at = new URL(begin.headers.get('location')!);
    fake.nonce = at.searchParams.get('nonce')!;
    const state = begin.headers.getSetCookie()[0]!.split(';')[0]!;
    const end = await fetch(`${url}/auth/callback?state=${at.searchParams.get('state')}&code=${email}`, {
      redirect: 'manual', headers: { cookie: state },
    });
    const cookie = end.headers.getSetCookie().find((c) => c.startsWith('aiobs_session='))?.split(';')[0] ?? '';
    return { cookie, location: end.headers.get('location') };
  };
  const get = (path: string, cookie: string) => fetch(`${url}${path}`, { headers: { cookie } });
  const post = (path: string, cookie: string, body: object, origin = url) => fetch(`${url}${path}`, {
    method: 'POST', headers: { cookie, origin, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const idOf = (email: string) => store.people().find((p) => p.email === email)!.id;
  return { url, config, store, google, fake, signIn, get, post, idOf };
}

const attributes = (values: Record<string, unknown>) =>
  Object.entries(values).map(([key, value]) => ({ key, value: { stringValue: String(value) } }));
const logs = (...events: Record<string, unknown>[]) => ({
  resourceLogs: [{ scopeLogs: [{ logRecords: events.map((e) => ({ attributes: attributes({
    'session.id': 's1', 'event.timestamp': new Date().toISOString(), 'event.sequence': 1,
    'vcs.repository.url.full': 'https://github.com/Acme/Site', 'app.entrypoint': 'cli', ...e,
  }) })) }] }],
});
const request = (id: string, over = {}) => ({
  'event.name': 'api_request', request_id: id, model: 'claude-opus-5-6', input_tokens: 10, output_tokens: 500,
  cache_read_tokens: 20_000, cache_creation_tokens: 3000, cache_creation_1h_tokens: 1000, duration_ms: 4000, ...over,
});
const send = (url: string, key: string, body: object, path = '/v1/logs') => fetch(`${url}${path}`, {
  method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
});

test('settings that would expose usage are refused', () => {
  const refuses = (over: object, message: RegExp) =>
    assert.throws(() => parseConfig(raw(over), '/x'), (e) => e instanceof ConfigError && message.test(e.message));
  refuses({ publicUrl: 'http://ai.acme.com' }, /https/);
  refuses({ publicUrl: 'https://ai.acme.com', listen: { host: '0.0.0.0' } }, /without HTTPS/);
  refuses({ publicUrl: 'nonsense' }, /full address/);
  refuses({ admins: [] }, /admins/);
  refuses({ google: { clientId: 'a', clientSecret: 'b' } }, /google.domain/);
  assert.equal(parseConfig(raw({ publicUrl: 'https://ai.acme.com', listen: { host: '0.0.0.0' }, behindProxy: true }), '/x').behindProxy, true);
  const path = join(tempDir(), 'team.json');
  writeFileSync(path, JSON.stringify(raw()), { mode: 0o644 });
  assert.throws(() => readConfig(path), /chmod 600/);
});

test('only accounts of the company get in', async (t) => {
  const { fake, signIn, get, url } = await company(t);
  for (const claims of [
    { hd: 'other.com' }, { hd: undefined }, { email_verified: false }, { aud: 'someone else' },
    { nonce: 'other' }, { exp: 1 }, { iss: 'https://evil.example' },
  ]) {
    fake.claims = claims;
    const { cookie, location } = await signIn('eve@acme.com');
    assert.equal(cookie, '', JSON.stringify(claims));
    assert.match(location!, /^\/\?problem=(domain|google)$/);
  }
  fake.claims = {};
  const { cookie, location } = await signIn('ann@acme.com');
  assert.equal(location, '/');
  assert.equal((await get('/api/me', cookie)).status, 200);
  assert.ok(fake.forms.at(-1)!.get('code_verifier'));
  assert.equal((await get('/api/me', '')).status, 401);
  // A callback opened in a browser that did not start the sign-in.
  const begin = await fetch(`${url}/auth/google`, { redirect: 'manual' });
  const state = new URL(begin.headers.get('location')!).searchParams.get('state');
  const stolen = await fetch(`${url}/auth/callback?state=${state}&code=ann@acme.com`, { redirect: 'manual' });
  assert.equal(stolen.headers.get('location'), '/?problem=expired');
});

test('people see their own usage, and admins see everyone', async (t) => {
  const { url, store, signIn, get, post, idOf } = await company(t);
  const ann = await signIn('ann@acme.com'), bob = await signIn('bob@acme.com'), boss = await signIn('boss@acme.com');
  const keys = ['ann', 'bob'].map((n) => store.createKey(idOf(`${n}@acme.com`), 'laptop'));
  // The sender cannot claim to be someone else.
  await send(url, keys[0]!, logs(request('r1', { 'user.email': 'bob@acme.com' })));
  await send(url, keys[1]!, logs(request('r2'), request('r3', { 'vcs.repository.url.full': 'https://github.com/acme/site.git' })));

  const report = async (cookie: string, query = '') => (await get(`/api/report?${query}`, cookie)).json() as any;
  assert.equal((await report(ann.cookie)).total.requests, 1);
  assert.deepEqual((await report(ann.cookie)).people.map((p: any) => p.name), ['ann']);
  assert.equal((await get(`/api/report?person=${idOf('bob@acme.com')}`, ann.cookie)).status, 403);
  assert.equal((await get('/api/admin', ann.cookie)).status, 403);
  assert.equal((await post('/api/admin/access', ann.cookie, { id: idOf('ann@acme.com'), admin: true })).status, 403);

  const all = await report(boss.cookie);
  assert.equal(all.total.requests, 3);
  assert.deepEqual(all.projects.map((p: any) => [p.name, p.people]), [['site', 2]]);
  assert.equal((await report(boss.cookie, `person=${idOf('bob@acme.com')}`)).total.requests, 2);

  const promote = { id: idOf('bob@acme.com'), admin: true };
  assert.equal((await post('/api/admin/access', boss.cookie, promote, 'https://evil.example')).status, 403);
  assert.equal((await post('/api/admin/access', boss.cookie, promote)).status, 200);
  assert.equal((await report(bob.cookie)).total.requests, 3);
  const mine = await (await get('/api/me/data', ann.cookie)).json() as any;
  assert.deepEqual(mine.requests.map((r: any) => r.id), ['r1']);
  assert.ok(!JSON.stringify(mine).includes('refresh'));
});

test('text a laptop sends is dropped, and a repeated export counts once', async (t) => {
  const { url, config, store, signIn, idOf } = await company(t);
  await signIn('ann@acme.com');
  const key = store.createKey(idOf('ann@acme.com'), 'laptop');
  const body = logs(
    request('r1'),
    { 'event.name': 'user_prompt', 'message.uuid': 'm1', prompt: 'zebra-secret', prompt_text: 'zebra-secret' },
    { 'event.name': 'tool_result', tool_use_id: 't1', tool_name: 'Bash', success: true, tool_input: 'zebra-secret', full_command: 'zebra-secret' },
    { 'event.name': 'tool_result', tool_use_id: 't2', tool_name: 'Bash', success: false, error: 'zebra-secret' },
    { 'event.name': 'tool_decision', tool_use_id: 't3', tool_name: 'Bash', decision: 'reject', source: 'user_reject' },
    { 'event.name': 'tool_decision', tool_use_id: 't4', tool_name: 'Bash', decision: 'reject', source: 'config' },
    { 'event.name': 'tool_decision', tool_use_id: 't1', tool_name: 'Bash', decision: 'accept', source: 'config' },
    { 'event.name': 'compaction', success: true }, { 'event.name': 'assistant_response', response: 'zebra-secret' },
  );
  const nano = (ms: number) => String(BigInt(ms) * 1_000_000n);
  const metrics = { resourceMetrics: [{ scopeMetrics: [{ metrics: [{ name: 'claude_code.commit.count', sum: {
    aggregationTemporality: 1, dataPoints: [{ startTimeUnixNano: nano(Date.now() - 1000), timeUnixNano: nano(Date.now()), asDouble: 2,
      attributes: attributes({ 'session.id': 's1' }) }],
  } }] }] }] };
  for (let i = 0; i < 2; i++) {
    assert.equal((await send(url, key, body)).status, 200);
    assert.equal((await send(url, key, metrics, '/v1/metrics')).status, 200);
  }
  const report = buildTeamReport(store, { days: 1, person: null, project: null });
  assert.equal(report.total.requests, 1);
  assert.deepEqual(report.tools, [{ name: 'Bash', calls: 4, failed: 1, refusedByUser: 1, refusedByRule: 1 }]);
  assert.deepEqual([report.activity.prompts, report.activity.compactions, report.activity.commits], [1, 1, 2]);
  assert.ok(Math.abs(report.waits[0]!.typical - 4) < 0.4);

  store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const file = readFileSync(config.database);
  assert.ok(!file.includes('zebra-secret'));
  assert.ok(!file.includes('refresh-ann'));
  assert.ok(!file.includes(key));
  assert.equal((await send(url, 'aiobs_wrong', body)).status, 401);
  assert.equal((await send(url, key, { resourceLogs: 5 })).status, 400);
});

test('a laptop connects with one command, keeps its settings and disconnects', async (t) => {
  const { url, store, signIn, get, post } = await company(t);
  const folder = tempDir();
  const path = join(folder, 'settings.json');
  writeFileSync(path, JSON.stringify({ theme: 'dark', env: { KEEP: 'me' } }));
  const env = { ...process.env, CLAUDE_CONFIG_DIR: folder, SSH_CONNECTION: 'x' };
  const child = spawn(process.execPath, [CLI, 'login', url], { env });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  const closed = new Promise((resolve) => child.on('close', resolve));
  while (!/code: ([A-Z-]{9})/.test(output)) await new Promise((r) => setTimeout(r, 20));
  const code = output.match(/code: ([A-Z-]{9})/)![1]!;

  const { cookie, location } = await signIn('ann@acme.com', code);
  assert.equal(location, `/connect?code=${code}`);
  assert.equal((await get(`/api/connect/look?code=${code}`, cookie)).status, 200);
  assert.equal((await post('/api/connect/approve', cookie, { code }, 'https://evil.example')).status, 403);
  assert.equal((await post('/api/connect/approve', cookie, { code })).status, 200);
  assert.equal((await post('/api/connect/approve', cookie, { code })).status, 404);
  assert.equal(await closed, 0);

  const saved = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(saved.theme, 'dark');
  assert.equal(saved.env.KEEP, 'me');
  assert.equal(saved.env.OTEL_EXPORTER_OTLP_ENDPOINT, url);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(readdirSync(join(folder, 'backups')).length, 1);
  const key = saved.env.OTEL_EXPORTER_OTLP_HEADERS.replace('Authorization=Bearer ', '');
  assert.equal((await send(url, key, logs(request('r1')))).status, 200);
  // The key sends. It does not read.
  assert.equal((await fetch(`${url}/api/report`, { headers: { authorization: `Bearer ${key}` } })).status, 401);

  const run = (...args: string[]) => new Promise<{ code: number; text: string }>((resolve) =>
    execFile(process.execPath, [CLI, ...args], { env }, (error, out, err) => resolve({ code: Number(error?.code ?? 0), text: out + err })));
  assert.match((await run('status')).text, /Connected to/);
  assert.equal((await run('logout')).code, 0);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { theme: 'dark', env: { KEEP: 'me' } });
  assert.equal((await send(url, key, logs(request('r2')))).status, 401);
  assert.equal(store.machines(store.people()[0]!.id).length, 0);

  const before = JSON.stringify({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4317' } });
  writeFileSync(path, before);
  const refused = await run('login', url);
  assert.equal(refused.code, 1);
  assert.match(refused.text, /already sends telemetry to http:\/\/127.0.0.1:4317/);
  assert.equal(readFileSync(path, 'utf8'), before);
  assert.equal((await run('login', 'http://ai.acme.com')).code, 1);
});

test('a closed Google account loses access, but an unreachable Google does not lock anyone out', async (t) => {
  const { url, store, google, fake, signIn, get, idOf } = await company(t);
  const { cookie } = await signIn('ann@acme.com');
  const key = store.createKey(idOf('ann@acme.com'), 'laptop');
  await send(url, key, logs(request('r1')));
  const works = async () => [(await get('/api/me', cookie)).status, (await send(url, key, logs())).status];
  const later = (days: number) => checkAccounts(store, google, Date.now() + days * DAY);

  fake.refresh = { status: 400, body: { error: 'invalid_grant' } };
  await checkAccounts(store, google);
  assert.deepEqual(await works(), [200, 200], 'checked at sign-in, so not due yet');
  fake.refresh = { status: 503, body: {} };
  await later(1);
  assert.deepEqual(await works(), [200, 200]);
  fake.refresh = { status: 200, body: {} };
  await later(1);
  assert.equal(fake.forms.at(-1)!.get('refresh_token'), 'refresh-ann@acme.com');
  assert.deepEqual(await works(), [200, 200]);
  fake.refresh = { status: 400, body: { error: 'invalid_grant' } };
  await later(2);
  assert.deepEqual(await works(), [401, 401]);
  assert.equal(buildTeamReport(store, { days: 1, person: null, project: null }).total.requests, 1);
});

test('an admin can cut someone off at once and delete their data', async (t) => {
  const { url, store, signIn, get, post, idOf } = await company(t);
  const ann = await signIn('ann@acme.com'), boss = await signIn('boss@acme.com');
  const id = idOf('ann@acme.com');
  const key = store.createKey(id, 'laptop');
  await send(url, key, logs(request('r1')));
  assert.equal((await post('/api/admin/access', boss.cookie, { id, blocked: true })).status, 200);
  assert.equal((await get('/api/me', ann.cookie)).status, 401);
  assert.equal((await send(url, key, logs(request('r2')))).status, 401);
  assert.equal((await signIn('ann@acme.com')).location, '/?problem=blocked');
  assert.equal((await post('/api/admin/access', boss.cookie, { id: idOf('boss@acme.com'), blocked: true })).status, 400);

  await post('/api/admin/expected', boss.cookie, { emails: ['Cat@acme.com'] });
  assert.deepEqual((await (await get('/api/admin', boss.cookie)).json() as any).notSignedIn, ['cat@acme.com']);

  const charge = { who: 'ann@acme.com', at: Date.now() - 1000, model: 'm', tokens: 1, usedUsd: 1, chargedUsd: 1 };
  store.replaceCharges('cursor', 0, Date.now(), [charge]);
  store.erase(id);
  store.replaceCharges('cursor', 0, Date.now(), [charge]);
  for (const table of ['requests', 'daily', 'waits', 'counts', 'counted', 'charges', 'keys']) {
    assert.equal(store.all(`SELECT count(*) AS n FROM ${table}`)[0].n, 0, table);
  }
  assert.deepEqual(store.people().map((p) => p.email), ['boss@acme.com']);
});

test('Cursor and Copilot are fetched per person, and fetching again changes nothing', async (t) => {
  const { config, store, signIn, idOf } = await company(t);
  await signIn('ann@acme.com');
  const now = Date.now();
  const today = Math.floor(now / DAY) * DAY;
  const asked: string[] = [];
  const api = await serve(t, async (req, response) => {
    const url = new URL(req.url!, 'http://x');
    asked.push(url.pathname);
    if (url.pathname.startsWith('/nowhere')) return reply(response, {}, 500);
    if (url.pathname === '/teams/filtered-usage-events') {
      assert.equal(req.headers.authorization, `Basic ${Buffer.from('ck:').toString('base64')}`);
      const { page } = JSON.parse(await bodyOf(req));
      return reply(response, {
        pagination: { hasNextPage: page === 1 },
        usageEvents: [{ timestamp: String(now - page * 1000), userEmail: 'Ann@acme.com', model: 'm1', chargedCents: 0,
          tokenUsage: { inputTokens: 5, outputTokens: 5, totalCents: 50 } }],
      });
    }
    if (url.pathname.endsWith('/seats')) return reply(response, { seats: [{ assignee: { login: 'AnnHub' } }] });
    if (url.pathname.endsWith('/ai_credit/usage')) {
      const isToday = Number(url.searchParams.get('day')) === new Date(today).getUTCDate() && Number(url.searchParams.get('month')) === new Date(today).getUTCMonth() + 1;
      return reply(response, { usageItems: isToday ? [
        { product: 'Copilot', sku: 's', model: 'gpt', grossAmount: 2, netAmount: 0.5, tokenInput: 7 },
        { product: 'Actions', sku: 's', model: '', grossAmount: 9, netAmount: 9 }] : [] });
    }
    if (url.pathname.endsWith('/users-1-day')) return reply(response, { download_links: [`${api}/file?${url.searchParams}`] });
    assert.equal(req.headers.authorization, undefined);
    response.end(`${JSON.stringify({ user_login: 'AnnHub', day: url.searchParams.get('day'), user_initiated_interaction_count: 3 })}\n`);
  });
  const withTools = { ...config, cursor: { apiKey: 'ck' }, copilot: { organization: 'acme', token: 'gt' } };
  const fetchAt = (time: number) => fetchCharges(store, withTools, { cursor: api, github: api }, time);
  await fetchAt(now);
  const calls = asked.length;
  await fetchAt(now + 60_000);
  assert.equal(asked.length, calls, 'not due again yet');
  store.setNote('cursor_tried', '0');
  store.setNote('copilot_tried', '0');
  await fetchAt(now + 60_000);

  const report = () => buildTeamReport(store, { days: 2, person: null, project: null, now });
  assert.deepEqual(report().otherTools.map((o) => [o.source, o.total, o.unmatched]), [
    ['cursor', { used: 1, charged: 0 }, []], ['copilot', { used: 2, charged: 0.5 }, ['annhub']]]);
  assert.equal(report().total.cost, 0);
  assert.deepEqual(store.unmatchedGithub(), ['annhub']);
  store.matchGithub('AnnHub', idOf('ann@acme.com'));
  const [ann] = report().people;
  assert.deepEqual([ann!.cursor!.used, ann!.copilot!.charged], [1, 0.5]);
  assert.equal(report().copilotActivity[0]!.prompts, 3);

  store.setNote('cursor_tried', '0');
  await fetchCharges(store, withTools, { cursor: `${api}/nowhere`, github: api }, now + 120_000);
  assert.ok(store.note('cursor_error'));
  assert.equal(report().otherTools[0]!.total!.used, 1);
});

test('added-up costs match single requests, move with the time zone, and old usage is deleted', async () => {
  const folder = tempDir();
  const open = (over = {}) => new TeamStore(parseConfig(raw(over), folder));
  let store = open();
  const person = store.signIn({ sub: '1', email: 'ann@acme.com', name: 'Ann', refreshToken: 'x' }).id;
  const at = (time: string) => ({ 'event.timestamp': time });
  const { requests, counts } = readLogs(logs(
    request('a', at('2026-12-09T19:30:00Z')), request('b', at('2026-12-10T10:00:00Z')),
    request('c', { ...at('2026-12-10T11:00:00Z'), model: 'claude-haiku-5-5', cache_read_tokens: 150_000 }),
    request('d', { ...at('2026-12-10T12:00:00Z'), model: 'unknown-9' })));
  store.saveUsage(person, requests, counts);
  const now = Date.parse('2026-12-10T13:00:00Z');
  const expected = requests.reduce((n, r) => n + (costOf(r)?.total ?? 0), 0);
  const report = () => buildTeamReport(store, { days: 2, person: null, project: null, now });
  const costs = () => report().daily.map((d) => d.cost > 0);
  assert.ok(Math.abs(report().total.cost - expected) < 1e-12);
  assert.ok(Math.abs(report().parts.reduce((n, p) => n + p.cost, 0) - expected) < 1e-12);
  assert.equal(report().total.unpricedRequests, 1);
  assert.deepEqual(costs(), [false, true]);
  store.close();

  store = open({ timeZone: 'UTC' });
  assert.deepEqual(costs(), [true, true]);
  assert.ok(Math.abs(report().total.cost - expected) < 1e-12);

  const copy = join(folder, 'copy.db');
  store.backup(copy);
  store.forgetOld(Date.parse('2027-12-10T13:00:00Z'));
  assert.equal(report().total.requests, 3, 'the oldest day is past a year');
  store.close();
  const restored = new TeamStore(parseConfig(raw({ timeZone: 'UTC' }), folder), copy);
  assert.equal(restored.all('SELECT count(*) AS n FROM requests')[0].n, 4);
  restored.close();
});
