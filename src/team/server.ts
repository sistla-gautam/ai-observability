import { createHash, randomBytes, randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type RequestListener, type Server } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import type { TeamConfig } from './config.ts';
import { Google, SignInRefused } from './google.ts';
import { readLogs, readMetrics } from './ingest.ts';
import { buildTeamReport } from './report.ts';
import type { Person, TeamStore } from './store.ts';

const JS = 'text/javascript; charset=utf-8';
const HTML = 'text/html; charset=utf-8';
/** Open to anyone: they hold no usage. */
const FILES: Record<string, [file: string, type: string]> = {
  '/': ['public/team.html', HTML],
  '/connect': ['public/connect.html', HTML],
  '/team.js': ['public/team.js', JS],
  '/connect.js': ['public/connect.js', JS],
  '/ui.js': ['public/ui.js', JS],
  '/style.css': ['public/style.css', 'text/css; charset=utf-8'],
  '/aiobs.mjs': ['cli/aiobs.mjs', JS],
};

const MAX_BODY_BYTES = 10 * 1024 * 1024;
const SIGN_IN_MS = 10 * 60_000;
const CONNECT_MS = 10 * 60_000;
/** Unfinished sign-ins and connections held at once. Past this, the oldest is dropped. */
const MAX_WAITING = 5_000;
/** No vowels, so a code never spells a word, and nothing that is easily misread. */
const CODE_LETTERS = 'BCDFGHJKLMNPQRSTVWXZ';

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Things that expire and must not pile up. */
class Waiting<T> {
  #items = new Map<string, { value: T; expires: number }>();
  #life: number;
  constructor(life: number) { this.#life = life; }

  add(key: string, value: T): void {
    const now = Date.now();
    for (const [k, item] of this.#items) {
      if (item.expires > now && this.#items.size < MAX_WAITING) break;
      this.#items.delete(k);
    }
    this.#items.set(key, { value, expires: now + this.#life });
  }

  get(key: string): T | undefined {
    const item = this.#items.get(key);
    return item && item.expires > Date.now() ? item.value : undefined;
  }

  take(key: string): T | undefined {
    const value = this.get(key);
    this.#items.delete(key);
    return value;
  }
}

interface Connection {
  machine: string;
  code: string;
  person: string | null;
}

async function readJson(request: IncomingMessage): Promise<any> {
  // Requiring JSON also keeps other web pages out: a browser will not send it across sites unasked.
  if (!/^application\/json\b/i.test(request.headers['content-type'] ?? '')) throw new HttpError(415, 'Send JSON');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'Too large');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'Not valid JSON');
  }
}

export function createTeamApp(store: TeamStore, config: TeamConfig, google = new Google(config)): Server {
  const secure = config.publicUrl.startsWith('https:');
  // The `__Host-` prefix makes browsers refuse the cookie from any other host or without HTTPS.
  const cookieName = (name: string) => `${secure ? '__Host-' : ''}aiobs_${name}`;
  const cookie = (name: string, value: string, seconds: number) =>
    `${cookieName(name)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${seconds}${secure ? '; Secure' : ''}`;
  const cookieOf = (request: IncomingMessage, name: string) =>
    (request.headers.cookie ?? '').split(/;\s*/).find((c) => c.startsWith(`${cookieName(name)}=`))?.split('=')[1] ?? '';
  const bearer = (request: IncomingMessage) => request.headers.authorization?.match(/^Bearer (aiobs_[\w-]+)$/i)?.[1] ?? '';

  const signIns = new Waiting<{ nonce: string; verifier: string; next: string }>(SIGN_IN_MS);
  const connections = new Waiting<Connection>(CONNECT_MS);
  const byCode = new Waiting<string>(CONNECT_MS);

  const handle: RequestListener = async (request, response) => {
    const send = (status: number, type: string, body: string | Buffer, headers = {}) =>
      response.writeHead(status, {
        'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
        'content-security-policy': "default-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'",
        ...(secure ? { 'strict-transport-security': 'max-age=31536000' } : {}), ...headers,
      }).end(body);
    const json = (body: unknown, status = 200, headers = {}) => send(status, 'application/json', JSON.stringify(body), headers);
    const redirect = (location: string, cookies: string[] = []) => send(302, 'text/plain', '', { location, 'set-cookie': cookies });
    const allow = (method: string) => {
      if (request.method !== method) throw new HttpError(405, `Only ${method} is supported`);
    };

    const signedIn = (): Person => {
      const person = store.webSession(cookieOf(request, 'session'));
      if (!person) throw new HttpError(401, 'Sign in first');
      return person;
    };
    /** A change asked for by someone signed in, from our own page. */
    const change = async (): Promise<{ person: Person; body: any }> => {
      allow('POST');
      if (request.headers.origin !== config.publicUrl) throw new HttpError(403, 'Only the dashboard itself may do this');
      const person = signedIn();
      return { person, body: await readJson(request) };
    };
    const adminChange = async () => {
      const { person, body } = await change();
      if (!person.admin) throw new HttpError(403, 'Only an admin may do this');
      return { person, body };
    };
    const target = (id: unknown): Person => {
      const found = typeof id === 'string' ? store.person(id) : null;
      if (!found) throw new HttpError(404, 'No such person');
      return found;
    };

    try {
      const url = new URL(request.url ?? '/', 'http://localhost');
      const path = url.pathname;
      switch (path) {
        case '/v1/logs':
        case '/v1/metrics': {
          allow('POST');
          const person = store.useKey(bearer(request));
          if (!person) throw new HttpError(401, 'This key is not valid. Run the login command again');
          const body = await readJson(request);
          try {
            if (path === '/v1/logs') {
              const { requests, counts } = readLogs(body);
              store.saveUsage(person, requests, counts);
            } else store.saveUsage(person, [], readMetrics(body));
          } catch (error) {
            if (error instanceof SyntaxError || error instanceof TypeError || error instanceof RangeError) {
              throw new HttpError(400, `Telemetry not understood: ${error.message}`);
            }
            throw error;
          }
          return json({});
        }

        case '/auth/google': {
          allow('GET');
          const [state, nonce, verifier] = [0, 0, 0].map(() => randomBytes(32).toString('base64url')) as [string, string, string];
          const code = url.searchParams.get('code') ?? '';
          // Only our own two pages, so a link cannot send someone elsewhere after signing in.
          signIns.add(state, { nonce, verifier, next: /^[A-Z]{4}-[A-Z]{4}$/.test(code) ? `/connect?code=${code}` : '/' });
          const challenge = createHash('sha256').update(verifier).digest('base64url');
          return redirect(google.signInUrl(state, nonce, challenge), [cookie('state', state, SIGN_IN_MS / 1000)]);
        }

        case '/auth/callback': {
          allow('GET');
          const state = url.searchParams.get('state') ?? '';
          const waiting = signIns.take(state);
          const clear = cookie('state', '', 0);
          // The cookie proves this browser started the sign-in.
          if (!waiting || cookieOf(request, 'state') !== state) return redirect('/?problem=expired', [clear]);
          if (!url.searchParams.get('code')) return redirect('/?problem=google', [clear]);
          try {
            const person = store.signIn(await google.identify(url.searchParams.get('code')!, waiting.verifier, waiting.nonce));
            if (person.blocked) {
              store.signOutEverywhere(person.id);
              return redirect('/?problem=blocked', [clear]);
            }
            return redirect(waiting.next, [clear, cookie('session', store.startWebSession(person.id), 7 * 86_400)]);
          } catch (error) {
            console.error(`Sign-in failed: ${(error as Error).message}`);
            return redirect(`/?problem=${error instanceof SignInRefused ? error.reason : 'google'}`, [clear]);
          }
        }

        case '/api/sign-out': {
          await change();
          store.endWebSession(cookieOf(request, 'session'));
          return json({}, 200, { 'set-cookie': cookie('session', '', 0) });
        }

        // Connecting a laptop. The laptop asks, a signed-in person approves in any browser, the laptop collects its key.
        case '/api/connect/start': {
          allow('POST');
          const body = await readJson(request);
          const machine = String(body?.machine ?? '').replace(/[^\p{L}\p{N} ._-]/gu, '').slice(0, 60) || 'Unnamed laptop';
          const letters = Array.from({ length: 8 }, () => CODE_LETTERS[randomInt(CODE_LETTERS.length)]).join('');
          const code = `${letters.slice(0, 4)}-${letters.slice(4)}`;
          const secret = randomBytes(32).toString('base64url');
          connections.add(secret, { machine, code, person: null });
          byCode.add(code, secret);
          return json({ secret, code, url: `${config.publicUrl}/connect?code=${code}`, expiresIn: CONNECT_MS / 1000 });
        }
        case '/api/connect/finish': {
          allow('POST');
          const secret = String((await readJson(request))?.secret ?? '');
          const connection = connections.get(secret);
          if (!connection) throw new HttpError(410, 'This login has expired. Start again');
          if (!connection.person) return json({ waiting: true }, 202);
          connections.take(secret);
          const person = store.person(connection.person);
          if (!person || person.blocked) throw new HttpError(403, 'Your access was removed');
          return json({ key: store.createKey(person.id, connection.machine), email: person.email });
        }
        case '/api/connect/look': {
          allow('GET');
          const person = signedIn();
          const connection = connections.get(byCode.get(url.searchParams.get('code') ?? '') ?? '');
          if (!connection) throw new HttpError(404, 'This code is not valid or has expired. Run the login command again.');
          return json({ machine: connection.machine, email: person.email });
        }
        case '/api/connect/approve': {
          const { person, body } = await change();
          const connection = connections.get(byCode.take(String(body?.code ?? '')) ?? '');
          if (!connection) throw new HttpError(404, 'This code is not valid or has expired. Run the login command again.');
          connection.person = person.id;
          return json({});
        }
        case '/api/disconnect': {
          allow('POST');
          store.cancelKey(bearer(request));
          return json({});
        }

        case '/api/me': {
          allow('GET');
          const person = signedIn();
          return json({
            id: person.id, name: person.name, email: person.email, admin: person.admin,
            company: config.company, publicUrl: config.publicUrl, retentionDays: config.retentionDays, timeZone: config.timeZone,
            admins: store.people().filter((p) => p.admin && !p.blocked).map((p) => p.name), laptops: store.machines(person.id),
          });
        }
        case '/api/me/data': {
          allow('GET');
          return json(store.everythingAbout(signedIn().id), 200, { 'content-disposition': 'attachment; filename="my-usage.json"' });
        }
        case '/api/me/disconnect': {
          const { person, body } = await change();
          store.cancelMachine(person.id, String(body?.id ?? ''));
          return json({});
        }

        case '/api/report': {
          allow('GET');
          const person = signedIn();
          const asked = url.searchParams.get('person') || null;
          // The one place that decides whose usage is read.
          if (!person.admin && asked && asked !== person.id) throw new HttpError(403, 'You can only see your own usage');
          const daysText = url.searchParams.get('days') ?? '30';
          const days = daysText === 'all' ? null : Number(daysText);
          if (days !== null && (!Number.isInteger(days) || days < 1 || days > 3650)) {
            throw new HttpError(400, 'days must be "all" or a whole number from 1 to 3650');
          }
          return json(buildTeamReport(store, { days, person: person.admin ? asked : person.id, project: url.searchParams.get('project') }));
        }

        case '/api/admin': {
          allow('GET');
          if (!signedIn().admin) throw new HttpError(403, 'Only an admin may see this');
          const people = store.people().map((p) => {
            const laptops = store.machines(p.id);
            return {
              ...p, fixedAdmin: config.admins.includes(p.email), laptops: laptops.length,
              lastUsed: laptops.reduce<number | null>((n, l) => (l.lastUsed && l.lastUsed > (n ?? 0) ? l.lastUsed : n), null),
            };
          });
          const emails = new Set(people.map((p) => p.email));
          const source = (name: string, on: boolean) => ({
            name, on, fetchedAt: Number(store.note(`${name}_fetched`)) || null, error: store.note(`${name}_error`) || null,
          });
          return json({
            people, expected: store.expected(), notSignedIn: store.expected().filter((e) => !emails.has(e)),
            unmatchedGithub: store.unmatchedGithub(),
            githubNames: store.all('SELECT login, person FROM github_names ORDER BY login'),
            sources: [source('cursor', Boolean(config.cursor)), source('copilot', Boolean(config.copilot)), source('copilot_activity', Boolean(config.copilot))],
          });
        }
        case '/api/admin/access': {
          const { person, body } = await adminChange();
          const other = target(body?.id);
          if (other.id === person.id) throw new HttpError(400, 'You cannot change your own access');
          if (config.admins.includes(other.email)) throw new HttpError(400, 'This admin is set in the settings file. Change it there');
          if (![body.admin, body.blocked].every((v) => v === undefined || typeof v === 'boolean')) throw new HttpError(400, 'Not understood');
          store.setAccess(other.id, { admin: body.admin, blocked: body.blocked });
          return json({});
        }
        case '/api/admin/erase': {
          const { person, body } = await adminChange();
          const other = target(body?.id);
          if (other.id === person.id) throw new HttpError(400, 'Another admin has to delete your data');
          store.erase(other.id);
          return json({});
        }
        case '/api/admin/expected': {
          const { body } = await adminChange();
          const emails = body?.emails;
          if (!Array.isArray(emails) || !emails.every((e) => typeof e === 'string' && /^[^\s@]+@[^\s@]+$/.test(e))) {
            throw new HttpError(400, 'Give one email per line');
          }
          store.setExpected(emails.map((e) => e.toLowerCase()));
          return json({});
        }
        case '/api/admin/github': {
          const { body } = await adminChange();
          if (typeof body?.login !== 'string' || !body.login) throw new HttpError(400, 'Not understood');
          store.matchGithub(body.login, body.person === null ? null : target(body.person).id);
          return json({});
        }
      }

      const file = FILES[path];
      if (!file) throw new HttpError(404, 'Not found');
      allow('GET');
      send(200, file[1], await readFile(new URL(`../../${file[0]}`, import.meta.url)));
    } catch (error) {
      if (response.headersSent) return void response.end();
      if (error instanceof HttpError) return json({ error: error.message }, error.status, error.status === 413 ? { connection: 'close' } : {});
      console.error(error);
      json({ error: 'Something went wrong. See the server log.' }, 500);
    }
  };

  return config.tls
    ? createTlsServer({ cert: readFileSync(config.tls.cert), key: readFileSync(config.tls.key) }, handle)
    : createServer(handle);
}
