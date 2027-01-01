import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { PRICE_LIST, costOf, normalizeModel } from '../pricing.ts';
import type { TeamConfig } from './config.ts';
import type { Identity } from './google.ts';
import type { Count, TeamRequest } from './ingest.ts';

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS people (
    id TEXT PRIMARY KEY, sub TEXT NOT NULL UNIQUE, email TEXT NOT NULL, name TEXT NOT NULL,
    admin INTEGER NOT NULL DEFAULT 0, blocked INTEGER NOT NULL DEFAULT 0,
    refresh_token BLOB, checked_at INTEGER NOT NULL, created_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS web_sessions (
    hash TEXT PRIMARY KEY, person TEXT NOT NULL, expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS keys (
    hash TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE, person TEXT NOT NULL, machine TEXT NOT NULL,
    created_at INTEGER NOT NULL, last_used INTEGER
  ) STRICT;
  CREATE TABLE IF NOT EXISTS requests (
    person TEXT NOT NULL, id TEXT NOT NULL, session TEXT NOT NULL, timestamp TEXT NOT NULL, day TEXT NOT NULL,
    model TEXT NOT NULL, project TEXT NOT NULL, app TEXT NOT NULL,
    input INTEGER NOT NULL, cache_write_5m INTEGER NOT NULL, cache_write_1h INTEGER NOT NULL,
    cache_read INTEGER NOT NULL, output INTEGER NOT NULL, fast INTEGER NOT NULL, duration_ms REAL,
    PRIMARY KEY (person, id)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS requests_by_day ON requests (day);
  -- Requests added up, so a year for a whole company can be reported without reading each one.
  CREATE TABLE IF NOT EXISTS daily (
    day TEXT NOT NULL, person TEXT NOT NULL, session TEXT NOT NULL, model TEXT NOT NULL,
    project TEXT NOT NULL, app TEXT NOT NULL,
    requests INTEGER NOT NULL, prompt_tokens INTEGER NOT NULL, cache_read_tokens INTEGER NOT NULL,
    input_usd REAL NOT NULL, cache_write_usd REAL NOT NULL, cache_read_usd REAL NOT NULL, output_usd REAL NOT NULL,
    usd REAL NOT NULL, without_cache_usd REAL NOT NULL, unpriced INTEGER NOT NULL,
    PRIMARY KEY (day, person, session, model, project, app)
  ) STRICT, WITHOUT ROWID;
  -- How long requests took, in steps of ten percent.
  CREATE TABLE IF NOT EXISTS waits (
    day TEXT NOT NULL, person TEXT NOT NULL, project TEXT NOT NULL, model TEXT NOT NULL, step INTEGER NOT NULL,
    requests INTEGER NOT NULL, PRIMARY KEY (day, person, project, model, step)
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS counts (
    day TEXT NOT NULL, person TEXT NOT NULL, project TEXT NOT NULL, kind TEXT NOT NULL,
    name TEXT NOT NULL, detail TEXT NOT NULL, value REAL NOT NULL,
    PRIMARY KEY (day, person, project, kind, name, detail)
  ) STRICT, WITHOUT ROWID;
  -- Ids of what is already in counts, hashed.
  CREATE TABLE IF NOT EXISTS counted (
    person TEXT NOT NULL, id BLOB NOT NULL, day TEXT NOT NULL, PRIMARY KEY (person, id)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS counted_by_day ON counted (day);
  -- What other tools say they charged. Never added to the list prices above.
  CREATE TABLE IF NOT EXISTS charges (
    source TEXT NOT NULL, who TEXT NOT NULL, day TEXT NOT NULL, at INTEGER NOT NULL, model TEXT NOT NULL,
    tokens INTEGER NOT NULL, used_usd REAL NOT NULL, charged_usd REAL NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS charges_by_time ON charges (source, at);
  CREATE TABLE IF NOT EXISTS copilot_days (
    who TEXT NOT NULL, day TEXT NOT NULL, prompts INTEGER NOT NULL, suggestions INTEGER NOT NULL,
    accepted INTEGER NOT NULL, lines_added INTEGER NOT NULL, lines_removed INTEGER NOT NULL,
    PRIMARY KEY (who, day)
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS github_names (login TEXT PRIMARY KEY, person TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS expected (email TEXT PRIMARY KEY) STRICT;
  -- Names whose data was deleted, hashed, so fetching charges again does not bring it back.
  CREATE TABLE IF NOT EXISTS erased (who TEXT PRIMARY KEY, before INTEGER NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS notes (name TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
`;

export interface Person {
  id: string;
  email: string;
  name: string;
  admin: boolean;
  blocked: boolean;
}

export interface Charge {
  who: string;
  at: number;
  model: string;
  tokens: number;
  usedUsd: number;
  chargedUsd: number;
}

export interface CopilotDay {
  who: string;
  day: string;
  prompts: number;
  suggestions: number;
  accepted: number;
  linesAdded: number;
  linesRemoved: number;
}

const DAY_MS = 86_400_000;
const WEB_SESSION_MS = 7 * DAY_MS;
const QUARTER_HOUR = 15 * 60_000;

export const WAIT_STEP = 1.1;

const hash = (secret: string) => createHash('sha256').update(secret).digest('base64url');
const newSecret = () => randomBytes(32).toString('base64url');

export class TeamStore {
  readonly db: DatabaseSync;
  readonly #config: TeamConfig;
  readonly #cipherKey: Buffer;
  readonly #days = new Map<number, string>();
  readonly #format: Intl.DateTimeFormat;

  constructor(config: TeamConfig, path = config.database) {
    this.#config = config;
    // Keeps Google tokens unreadable in a copied database or backup.
    this.#cipherKey = Buffer.from(hkdfSync('sha256', config.google.clientSecret, '', 'refresh tokens', 32));
    this.#format = new Intl.DateTimeFormat('en-CA', {
      timeZone: config.timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    });
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
    this.db.exec(SCHEMA);
    this.#recalculate();
  }

  close(): void {
    this.db.close();
  }

  transaction(work: () => void): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      work();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  all<T = any>(sql: string, ...values: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...values) as T[];
  }

  run(sql: string, ...values: SQLInputValue[]): number {
    return Number(this.db.prepare(sql).run(...values).changes);
  }

  note(name: string): string | null {
    return (this.db.prepare('SELECT value FROM notes WHERE name = ?').get(name)?.value as string) ?? null;
  }

  setNote(name: string, value: string): void {
    this.run('INSERT INTO notes VALUES (?, ?) ON CONFLICT DO UPDATE SET value = excluded.value', name, value);
  }

  /** The company's calendar day. Every time zone changes day on a quarter hour. */
  dayOf(at: number): string {
    const slot = Math.floor(at / QUARTER_HOUR);
    let day = this.#days.get(slot);
    if (!day) {
      if (this.#days.size > 50_000) this.#days.clear();
      this.#days.set(slot, day = this.#format.format(new Date(at)));
    }
    return day;
  }

  /** Works out days and costs again after a price or the time zone changed. */
  #recalculate(): void {
    const basis = hash(`${PRICE_LIST}${this.#config.timeZone}`);
    if (this.note('basis') === basis) return;
    this.transaction(() => {
      this.db.exec('DELETE FROM daily; DELETE FROM waits;');
      const move = this.db.prepare('UPDATE requests SET day = ? WHERE person = ? AND id = ?');
      const add = this.#adder();
      const rows = this.db.prepare(`
        SELECT person, id, session AS sessionId, timestamp, day, model, project, app, input,
          cache_write_5m AS cacheWrite5m, cache_write_1h AS cacheWrite1h, cache_read AS cacheRead,
          output, fast, duration_ms AS duration FROM requests ORDER BY person, id`);
      // Changing rows while reading them is not safe, so moves wait until the end.
      const moves: [string, string, string][] = [];
      for (const row of rows.iterate() as Iterable<any>) {
        const day = this.dayOf(Date.parse(row.timestamp));
        if (day !== row.day) moves.push([day, row.person, row.id]);
        add(row.person, day, { ...row, fast: Boolean(row.fast), webSearches: 0, usOnly: false });
      }
      for (const values of moves) move.run(...values);
      this.setNote('basis', basis);
    });
  }

  #adder(): (person: string, day: string, request: TeamRequest) => void {
    const daily = this.db.prepare(`
      INSERT INTO daily VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT DO UPDATE SET requests = requests + 1,
        prompt_tokens = prompt_tokens + excluded.prompt_tokens,
        cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
        input_usd = input_usd + excluded.input_usd, cache_write_usd = cache_write_usd + excluded.cache_write_usd,
        cache_read_usd = cache_read_usd + excluded.cache_read_usd, output_usd = output_usd + excluded.output_usd,
        usd = usd + excluded.usd, without_cache_usd = without_cache_usd + excluded.without_cache_usd,
        unpriced = unpriced + excluded.unpriced`);
    const wait = this.db.prepare(`
      INSERT INTO waits VALUES (?, ?, ?, ?, ?, 1) ON CONFLICT DO UPDATE SET requests = requests + 1`);
    return (person, day, r) => {
      const cost = costOf(r);
      const model = normalizeModel(r.model);
      daily.run(
        day, person, r.sessionId, model, r.project, r.app,
        r.input + r.cacheWrite5m + r.cacheWrite1h + r.cacheRead, r.cacheRead,
        cost?.input ?? 0, cost?.cacheWrite ?? 0, cost?.cacheRead ?? 0, cost?.output ?? 0,
        cost?.total ?? 0, cost?.withoutCache ?? 0, cost ? 0 : 1);
      if (r.duration) wait.run(day, person, r.project, model, Math.ceil(Math.log(r.duration) / Math.log(WAIT_STEP)));
    };
  }

  /** Saving the same export twice changes nothing, so a laptop may retry. */
  saveUsage(person: string, requests: TeamRequest[], counts: Count[]): void {
    const request = this.db.prepare(`
      INSERT INTO requests VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`);
    const counted = this.db.prepare('INSERT INTO counted VALUES (?, ?, ?) ON CONFLICT DO NOTHING');
    const count = this.db.prepare(`
      INSERT INTO counts VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET value = value + excluded.value`);
    this.transaction(() => {
      const add = this.#adder();
      for (const r of requests) {
        const day = this.dayOf(Date.parse(r.timestamp));
        const { changes } = request.run(
          person, r.id, r.sessionId, r.timestamp, day, r.model, r.project, r.app,
          r.input, r.cacheWrite5m, r.cacheWrite1h, r.cacheRead, r.output, Number(r.fast), r.duration);
        if (changes) add(person, day, r);
      }
      for (const c of counts) {
        const day = this.dayOf(Date.parse(c.timestamp));
        const id = createHash('sha256').update(c.id).digest().subarray(0, 16);
        if (counted.run(person, id, day).changes) count.run(day, person, c.project, c.kind, c.name, c.detail, c.value);
      }
    });
  }

  // People and access

  #person(row: any): Person | null {
    if (!row) return null;
    const admin = Boolean(row.admin) || this.#config.admins.includes(row.email);
    return { id: row.id, email: row.email, name: row.name, admin, blocked: Boolean(row.blocked) };
  }

  person(id: string): Person | null {
    return this.#person(this.db.prepare('SELECT * FROM people WHERE id = ?').get(id));
  }

  people(): Person[] {
    return this.all('SELECT * FROM people ORDER BY name COLLATE NOCASE').map((row) => this.#person(row)!);
  }

  /** Records a successful Google sign-in. */
  signIn(identity: Identity, now = Date.now()): Person {
    this.run(`
      INSERT INTO people (id, sub, email, name, refresh_token, checked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (sub) DO UPDATE SET email = excluded.email, name = excluded.name,
        refresh_token = excluded.refresh_token, checked_at = excluded.checked_at`,
      randomUUID(), identity.sub, identity.email, identity.name, this.#encrypt(identity.refreshToken), now, now);
    return this.#person(this.db.prepare('SELECT * FROM people WHERE sub = ?').get(identity.sub))!;
  }

  #encrypt(text: string): Buffer {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#cipherKey, iv);
    const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]);
  }

  #decrypt(sealed: Uint8Array): string | null {
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.#cipherKey, sealed.subarray(0, 12));
      decipher.setAuthTag(sealed.subarray(12, 28));
      return Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]).toString('utf8');
    } catch {
      // The Google secret was changed since.
      return null;
    }
  }

  /** People with access whose Google account was last checked before the given time. */
  dueForCheck(before: number): { id: string; refreshToken: string | null }[] {
    return this.all(`
      SELECT id, refresh_token FROM people WHERE NOT blocked AND checked_at < ? AND (
        EXISTS (SELECT 1 FROM keys WHERE person = people.id) OR EXISTS (SELECT 1 FROM web_sessions WHERE person = people.id))`, before)
      .map((row) => ({ id: row.id, refreshToken: row.refresh_token ? this.#decrypt(row.refresh_token) : null }));
  }

  checked(id: string, now: number): void {
    this.run('UPDATE people SET checked_at = ? WHERE id = ?', now, id);
  }

  /** Ends every sign-in and cancels every key. Past usage stays. */
  signOutEverywhere(id: string): void {
    this.transaction(() => {
      this.run('DELETE FROM web_sessions WHERE person = ?', id);
      this.run('DELETE FROM keys WHERE person = ?', id);
      this.run('UPDATE people SET refresh_token = NULL WHERE id = ?', id);
    });
  }

  setAccess(id: string, change: { admin?: boolean; blocked?: boolean }): void {
    if (change.admin !== undefined) this.run('UPDATE people SET admin = ? WHERE id = ?', Number(change.admin), id);
    if (change.blocked !== undefined) this.run('UPDATE people SET blocked = ? WHERE id = ?', Number(change.blocked), id);
    if (change.blocked) this.signOutEverywhere(id);
  }

  startWebSession(person: string, now = Date.now()): string {
    const secret = newSecret();
    this.run('DELETE FROM web_sessions WHERE expires_at < ?', now);
    this.run('INSERT INTO web_sessions VALUES (?, ?, ?)', hash(secret), person, now + WEB_SESSION_MS);
    return secret;
  }

  webSession(secret: string, now = Date.now()): Person | null {
    const person = this.#person(this.db.prepare(`
      SELECT p.* FROM web_sessions w JOIN people p ON p.id = w.person WHERE w.hash = ? AND w.expires_at > ?`).get(hash(secret), now));
    return person?.blocked ? null : person;
  }

  endWebSession(secret: string): void {
    this.run('DELETE FROM web_sessions WHERE hash = ?', hash(secret));
  }

  /** Only a hash is kept, so the key cannot be read back. */
  createKey(person: string, machine: string, now = Date.now()): string {
    const key = `aiobs_${newSecret()}`;
    this.run('INSERT INTO keys VALUES (?, ?, ?, ?, ?, NULL)', hash(key), randomUUID(), person, machine, now);
    return key;
  }

  /** Whose key it is. Null when it was cancelled or never existed. */
  useKey(key: string, now = Date.now()): string | null {
    const row = this.db.prepare(`
      SELECT k.person, k.last_used FROM keys k JOIN people p ON p.id = k.person WHERE k.hash = ? AND NOT p.blocked`).get(hash(key));
    if (!row) return null;
    if (now - Number(row.last_used ?? 0) > 60_000) this.run('UPDATE keys SET last_used = ? WHERE hash = ?', now, hash(key));
    return row.person as string;
  }

  cancelKey(key: string): void {
    this.run('DELETE FROM keys WHERE hash = ?', hash(key));
  }

  cancelMachine(person: string, id: string): void {
    this.run('DELETE FROM keys WHERE person = ? AND id = ?', person, id);
  }

  machines(person: string): { id: string; machine: string; createdAt: number; lastUsed: number | null }[] {
    return this.all('SELECT id, machine, created_at AS createdAt, last_used AS lastUsed FROM keys WHERE person = ? ORDER BY created_at', person);
  }

  // Other tools

  #erasedHash(source: string, who: string): string {
    return hash(`${source}:${who}`);
  }

  #notErased(source: string): (row: { who: string }, at: number) => boolean {
    const erased = new Map(this.all('SELECT who, before FROM erased').map((r) => [r.who, r.before]));
    return ({ who }, at) => at >= (erased.get(this.#erasedHash(source, who)) ?? 0);
  }

  /** Replaces everything known for the period, so fetching it again never counts twice. */
  replaceCharges(source: 'cursor' | 'copilot', from: number, to: number, charges: Charge[]): void {
    const keep = this.#notErased(source);
    const insert = this.db.prepare('INSERT INTO charges VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    this.transaction(() => {
      this.run('DELETE FROM charges WHERE source = ? AND at >= ? AND at < ?', source, from, to);
      for (const c of charges) {
        if (c.at < from || c.at >= to || !keep(c, c.at)) continue;
        // Copilot reports whole UTC days, which must not move to another day here.
        const day = source === 'copilot' ? new Date(c.at).toISOString().slice(0, 10) : this.dayOf(c.at);
        insert.run(source, c.who, day, c.at, c.model, c.tokens, c.usedUsd, c.chargedUsd);
      }
    });
  }

  saveCopilotDays(rows: CopilotDay[]): void {
    const keep = this.#notErased('copilot');
    const insert = this.db.prepare('INSERT OR REPLACE INTO copilot_days VALUES (?, ?, ?, ?, ?, ?, ?)');
    this.transaction(() => {
      for (const r of rows) {
        if (keep(r, Date.parse(r.day))) insert.run(r.who, r.day, r.prompts, r.suggestions, r.accepted, r.linesAdded, r.linesRemoved);
      }
    });
  }

  matchGithub(login: string, person: string | null): void {
    if (person === null) this.run('DELETE FROM github_names WHERE login = ?', login.toLowerCase());
    else this.run('INSERT OR REPLACE INTO github_names VALUES (?, ?)', login.toLowerCase(), person);
  }

  /** Copilot names nobody has been matched to. */
  unmatchedGithub(): string[] {
    return this.all(`
      SELECT who FROM (SELECT who FROM charges WHERE source = 'copilot' UNION SELECT who FROM copilot_days)
      WHERE who NOT IN (SELECT login FROM github_names) ORDER BY who`).map((r) => r.who);
  }

  expected(): string[] {
    return this.all('SELECT email FROM expected ORDER BY email').map((r) => r.email);
  }

  setExpected(emails: string[]): void {
    this.transaction(() => {
      this.db.exec('DELETE FROM expected');
      for (const email of new Set(emails)) this.run('INSERT INTO expected VALUES (?)', email);
    });
  }

  // Keeping and deleting

  /** Everything stored about one person. Secrets are left out. */
  everythingAbout(id: string) {
    const [person] = this.all(`
      SELECT email, name, admin, blocked, created_at AS firstSignIn, checked_at AS lastGoogleCheck FROM people WHERE id = ?`, id);
    const logins = this.all('SELECT login FROM github_names WHERE person = ?', id).map((r) => r.login);
    const names = JSON.stringify(logins);
    return {
      person, laptops: this.machines(id), githubNames: logins,
      requests: this.all('SELECT * FROM requests WHERE person = ? ORDER BY timestamp', id),
      counts: this.all('SELECT * FROM counts WHERE person = ? ORDER BY day', id),
      cursorCharges: this.all("SELECT * FROM charges WHERE source = 'cursor' AND who = ? ORDER BY at", person?.email ?? ''),
      copilotCharges: this.all("SELECT * FROM charges WHERE source = 'copilot' AND who IN (SELECT value FROM json_each(?)) ORDER BY at", names),
      copilotDays: this.all('SELECT * FROM copilot_days WHERE who IN (SELECT value FROM json_each(?)) ORDER BY day', names),
    };
  }

  /** Deletes a person and all their usage. It cannot be undone. */
  erase(id: string, now = Date.now()): void {
    const person = this.person(id);
    if (!person) return;
    const logins = this.all('SELECT login FROM github_names WHERE person = ?', id).map((r) => r.login as string);
    this.transaction(() => {
      for (const table of ['requests', 'daily', 'waits', 'counts', 'counted', 'keys', 'web_sessions', 'github_names']) {
        this.run(`DELETE FROM ${table} WHERE person = ?`, id);
      }
      for (const [source, who] of [['cursor', person.email], ...logins.map((l) => ['copilot', l])] as [string, string][]) {
        this.run('DELETE FROM charges WHERE source = ? AND who = ?', source, who);
        this.run('INSERT OR REPLACE INTO erased VALUES (?, ?)', this.#erasedHash(source, who), now);
      }
      for (const login of logins) this.run('DELETE FROM copilot_days WHERE who = ?', login);
      this.run('DELETE FROM expected WHERE email = ?', person.email);
      this.run('DELETE FROM people WHERE id = ?', id);
    });
  }

  /** Deletes usage older than the company keeps it. */
  forgetOld(now = Date.now()): void {
    const before = this.dayOf(now - this.#config.retentionDays * DAY_MS);
    this.transaction(() => {
      for (const table of ['requests', 'daily', 'waits', 'counts', 'counted', 'charges', 'copilot_days']) {
        this.run(`DELETE FROM ${table} WHERE day < ?`, before);
      }
      // Someone who left keeps their name only as long as usage of theirs is kept.
      this.run(`
        DELETE FROM people WHERE created_at < ? AND id NOT IN (SELECT person FROM keys)
          AND id NOT IN (SELECT person FROM web_sessions) AND id NOT IN (SELECT person FROM daily)
          AND id NOT IN (SELECT person FROM counts) AND id NOT IN (SELECT person FROM github_names)
          AND NOT blocked AND email NOT IN (SELECT who FROM charges WHERE source = 'cursor')`,
        now - this.#config.retentionDays * DAY_MS);
    });
  }

  /** Writes one complete file, safe to do while the server runs. */
  backup(path: string): void {
    this.db.prepare('VACUUM INTO ?').run(path);
  }
}
