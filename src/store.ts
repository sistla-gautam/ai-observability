import { mkdirSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Metric, TelemetryRequest } from './telemetry.ts';
import type { ParsedFile, SessionEvent, Source, ToolCall, UsageRequest } from './types.ts';

const UNKNOWN_PROJECT = 'Unknown project';

/** Columns added since the first version, in the order they were added. */
const ADDED_COLUMNS = {
  requests: {
    request_id: 'TEXT',
    from_telemetry: 'INTEGER NOT NULL DEFAULT 0',
    app: 'TEXT',
    duration_ms: 'REAL',
  },
  tool_calls: {
    refused_by: 'TEXT',
    result: 'TEXT',
  },
};

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS files (
    source TEXT NOT NULL, path TEXT NOT NULL, size INTEGER NOT NULL, mtime REAL NOT NULL,
    PRIMARY KEY (source, path)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS sessions (
    source TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL,
    PRIMARY KEY (source, id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS requests (
    source TEXT NOT NULL, id TEXT NOT NULL, session_id TEXT NOT NULL, agent_id TEXT,
    timestamp TEXT NOT NULL, model TEXT NOT NULL, project TEXT NOT NULL,
    input INTEGER NOT NULL, cache_write_5m INTEGER NOT NULL, cache_write_1h INTEGER NOT NULL,
    cache_read INTEGER NOT NULL, output INTEGER NOT NULL, web_searches INTEGER NOT NULL,
    fast INTEGER NOT NULL, us_only INTEGER NOT NULL,
    request_id TEXT, from_telemetry INTEGER NOT NULL DEFAULT 0, app TEXT, duration_ms REAL,
    PRIMARY KEY (source, id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS tool_calls (
    source TEXT NOT NULL, id TEXT NOT NULL, request_id TEXT NOT NULL,
    name TEXT NOT NULL, failed INTEGER NOT NULL, refused_by TEXT, result TEXT,
    PRIMARY KEY (source, id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS prompts (
    source TEXT NOT NULL, id TEXT NOT NULL, session_id TEXT NOT NULL, timestamp TEXT NOT NULL,
    relayed INTEGER NOT NULL, path TEXT NOT NULL, label TEXT, repeated INTEGER,
    PRIMARY KEY (source, id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS events (
    source TEXT NOT NULL, id TEXT NOT NULL, session_id TEXT NOT NULL, timestamp TEXT NOT NULL, kind TEXT NOT NULL,
    PRIMARY KEY (source, id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS servers (
    source TEXT NOT NULL, session_id TEXT NOT NULL, name TEXT NOT NULL, label TEXT,
    PRIMARY KEY (source, session_id, name)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS budgets (project TEXT PRIMARY KEY, monthly_usd REAL NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS alerts (
    project TEXT NOT NULL, month TEXT NOT NULL, level INTEGER NOT NULL,
    PRIMARY KEY (project, month, level)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value REAL NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS metrics (
    source TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL, session_id TEXT NOT NULL,
    start TEXT NOT NULL, end TEXT NOT NULL, value REAL NOT NULL,
    PRIMARY KEY (source, name, kind, session_id, start, end)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS requests_by_request_id ON requests (source, request_id);
  CREATE INDEX IF NOT EXISTS requests_by_session ON requests (source, session_id, timestamp);
`;

/** Telemetry does not name a project, so it takes the first one its session worked in. */
const projectSql = (table: 'r' | 'm' | 'e') => {
  const fromSession = `coalesce((
    SELECT p.project FROM requests p
    WHERE p.source = ${table}.source AND p.session_id = ${table}.session_id AND NOT p.from_telemetry
    ORDER BY p.timestamp LIMIT 1), '${UNKNOWN_PROJECT}')`;
  return table !== 'r' ? fromSession : `CASE WHEN r.from_telemetry THEN ${fromSession} ELSE r.project END`;
};

export interface StoredRequest extends UsageRequest {
  source: string;
  /** Known only from telemetry: Claude Code left it out of its transcripts. */
  background: boolean;
  title: string | null;
  /** Milliseconds. Known only when telemetry reported the request. */
  duration: number | null;
}

export interface StoredToolCall extends Omit<ToolCall, 'id'> {
  source: string;
}

export interface StoredPrompt {
  source: string;
  id: string;
  sessionId: string;
  timestamp: string;
  relayed: boolean;
  /** The kind of work it asked for. Null until labelled. */
  label: string | null;
  /** Asks again for something already asked for. Null until labelled. */
  repeated: boolean | null;
}

export interface StoredEvent extends Omit<SessionEvent, 'id'> {
  source: string;
  project: string;
}

export interface StoredServer {
  source: string;
  sessionId: string;
  name: string;
  label: string | null;
}

export interface Budget {
  /** Empty for all projects together. */
  project: string;
  monthlyUsd: number;
}

export interface StoredMetric extends Metric {
  source: string;
  project: string;
}

export interface SyncResult {
  files: number;
  changedFiles: number;
  skippedLines: number;
}

/**
 * Keeps usage after Claude Code deletes the transcripts it came from (30 days
 * by default). Holds counts and names only, never prompts, replies or tool input.
 */
export class Store {
  #db: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path);
    this.#db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    this.#migrate();
    this.#db.exec(SCHEMA);
  }

  /** Adds columns that older databases lack. Transcripts are read again to fill them. */
  #migrate(): void {
    const missing = Object.entries(ADDED_COLUMNS).flatMap(([table, added]) => {
      const columns = this.#db.prepare('SELECT name FROM pragma_table_info(?)').all(table);
      if (!columns.length) return [];
      return Object.entries(added)
        .filter(([name]) => !columns.some((c) => c.name === name))
        .map(([name, type]) => `ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    });
    if (!missing.length) return;
    this.#transaction(() => {
      for (const statement of missing) this.#db.exec(statement);
      this.#db.exec('DELETE FROM files');
    });
  }

  #transaction(work: () => void): void {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      work();
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  close(): void {
    this.#db.close();
  }

  /** Reads every file that changed since the last sync. */
  async sync(source: Source): Promise<SyncResult> {
    const known = this.#db.prepare('SELECT size, mtime FROM files WHERE source = ? AND path = ?');
    const paths = await source.listFiles();
    const result: SyncResult = { files: paths.length, changedFiles: 0, skippedLines: 0 };
    for (const path of paths) {
      // Taken before reading, so lines added meanwhile are picked up next time.
      const { size, mtimeMs } = await stat(path);
      const seen = known.get(source.id, path);
      if (seen?.size === size && seen.mtime === mtimeMs) continue;
      const parsed = await source.parseFile(path);
      this.#save(source.id, path, size, mtimeMs, parsed);
      result.changedFiles++;
      result.skippedLines += parsed.skippedLines;
    }
    return result;
  }

  #save(source: string, path: string, size: number, mtime: number, parsed: ParsedFile): void {
    // A forked session copies earlier responses into a new file. The first
    // session to record a request keeps it, so it is only counted once.
    const request = this.#db.prepare(`
      INSERT INTO requests VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, NULL)
      ON CONFLICT DO UPDATE SET request_id = excluded.request_id, app = excluded.app,
        input = excluded.input, cache_write_5m = excluded.cache_write_5m,
        cache_write_1h = excluded.cache_write_1h, cache_read = excluded.cache_read,
        output = excluded.output, web_searches = excluded.web_searches`);
    const tool = this.#db.prepare(`
      INSERT INTO tool_calls VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT DO UPDATE SET failed = max(failed, excluded.failed),
        refused_by = coalesce(excluded.refused_by, refused_by), result = excluded.result`);
    const prompt = this.#db.prepare(`
      INSERT INTO prompts VALUES (?, ?, ?, ?, ?, ?, NULL, NULL) ON CONFLICT DO NOTHING`);
    const event = this.#db.prepare('INSERT INTO events VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING');
    const server = this.#db.prepare(`
      INSERT INTO servers VALUES (?, ?, ?, ?)
      ON CONFLICT DO UPDATE SET label = coalesce(excluded.label, label)`);
    const title = this.#db.prepare(`
      INSERT INTO sessions VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET title = excluded.title`);
    const file = this.#db.prepare(`
      INSERT INTO files VALUES (?, ?, ?, ?)
      ON CONFLICT DO UPDATE SET size = excluded.size, mtime = excluded.mtime`);

    this.#transaction(() => {
      for (const r of parsed.requests) {
        request.run(
          source, r.id, r.sessionId, r.agentId, r.timestamp, r.model, r.project,
          r.input, r.cacheWrite5m, r.cacheWrite1h, r.cacheRead, r.output, r.webSearches,
          Number(r.fast), Number(r.usOnly), r.requestId, r.app,
        );
      }
      for (const t of parsed.toolCalls) {
        tool.run(source, t.id, t.requestId, t.name, Number(t.failed), t.refusedBy, t.result);
      }
      // The text of a prompt stops here. Only its place in the session is kept.
      for (const p of parsed.prompts) prompt.run(source, p.id, p.sessionId, p.timestamp, Number(p.relayed), path);
      for (const e of parsed.events) event.run(source, e.id, e.sessionId, e.timestamp, e.kind);
      for (const s of parsed.servers) server.run(source, s.sessionId, s.name, s.label);
      for (const [id, text] of parsed.titles) title.run(source, id, text);
      file.run(source, path, size, mtime);
    });
  }

  /** Saving the same export twice changes nothing, so a sender may retry. */
  saveTelemetry(source: string, requests: TelemetryRequest[], metrics: Metric[]): void {
    const request = this.#db.prepare(`
      INSERT INTO requests VALUES (?, ?, ?, NULL, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, ?)
      ON CONFLICT DO NOTHING`);
    const metric = this.#db.prepare('INSERT INTO metrics VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING');
    this.#transaction(() => {
      for (const r of requests) {
        request.run(
          source, `telemetry:${r.id}`, r.sessionId, r.timestamp, r.model,
          r.input, r.cacheWrite5m, r.cacheWrite1h, r.cacheRead, r.output, r.webSearches,
          Number(r.fast), Number(r.usOnly), r.requestId, r.duration,
        );
      }
      for (const m of metrics) metric.run(source, m.name, m.kind, m.sessionId, m.start, m.end, m.value);
    });
  }

  /** A request reported by both telemetry and a transcript is returned once, from the transcript. */
  requests(): StoredRequest[] {
    const rows = this.#db.prepare(`
      SELECT r.source, r.id, r.session_id AS sessionId, r.agent_id AS agentId, r.timestamp, r.model,
        ${projectSql('r')} AS project,
        CASE WHEN r.from_telemetry THEN (
          SELECT p.app FROM requests p
          WHERE p.source = r.source AND p.session_id = r.session_id AND NOT p.from_telemetry LIMIT 1
        ) ELSE r.app END AS app, r.request_id AS requestId, r.from_telemetry AS background,
        coalesce(r.duration_ms, (
          SELECT t.duration_ms FROM requests t
          WHERE t.source = r.source AND t.request_id = r.request_id AND t.from_telemetry LIMIT 1
        )) AS duration, r.input, r.cache_write_5m AS cacheWrite5m, r.cache_write_1h AS cacheWrite1h,
        r.cache_read AS cacheRead, r.output, r.web_searches AS webSearches, r.fast,
        r.us_only AS usOnly, s.title
      FROM requests r LEFT JOIN sessions s ON s.source = r.source AND s.id = r.session_id
      WHERE NOT r.from_telemetry OR r.request_id IS NULL OR NOT EXISTS (
        SELECT 1 FROM requests t
        WHERE t.source = r.source AND t.request_id = r.request_id AND NOT t.from_telemetry)
      ORDER BY r.timestamp`).all() as any[];
    return rows.map((r) => ({
      ...r, fast: Boolean(r.fast), usOnly: Boolean(r.usOnly), background: Boolean(r.background),
    }));
  }

  metrics(): StoredMetric[] {
    return this.#db.prepare(`
      SELECT m.source, m.name, m.kind, m.session_id AS sessionId, m.start, m.end, m.value,
        ${projectSql('m')} AS project
      FROM metrics m`).all() as unknown as StoredMetric[];
  }

  toolCalls(): StoredToolCall[] {
    const rows = this.#db
      .prepare('SELECT source, request_id AS requestId, name, failed, refused_by AS refusedBy, result FROM tool_calls')
      .all() as any[];
    return rows.map((r) => ({ ...r, failed: Boolean(r.failed) }));
  }

  prompts(): StoredPrompt[] {
    const rows = this.#db.prepare(`
      SELECT source, id, session_id AS sessionId, timestamp, relayed, label, repeated
      FROM prompts ORDER BY timestamp`).all() as any[];
    return rows.map((r) => ({
      ...r, relayed: Boolean(r.relayed), repeated: r.repeated === null ? null : Boolean(r.repeated),
    }));
  }

  events(): StoredEvent[] {
    return this.#db.prepare(`
      SELECT e.source, e.session_id AS sessionId, e.timestamp, e.kind, ${projectSql('e')} AS project
      FROM events e`).all() as unknown as StoredEvent[];
  }

  servers(): StoredServer[] {
    return this.#db.prepare('SELECT source, session_id AS sessionId, name, label FROM servers')
      .all() as unknown as StoredServer[];
  }

  /** Prompts still to be labelled, by the transcript that holds their text. */
  unlabelled(source: string): Map<string, Set<string>> {
    const rows = this.#db.prepare('SELECT path, id FROM prompts WHERE source = ? AND label IS NULL ORDER BY timestamp')
      .all(source) as { path: string; id: string }[];
    const byPath = Map.groupBy(rows, (r) => r.path);
    return new Map([...byPath].map(([path, items]) => [path, new Set(items.map((i) => i.id))]));
  }

  label(source: string, id: string, label: string, repeated: boolean): void {
    this.#db.prepare('UPDATE prompts SET label = ?, repeated = ? WHERE source = ? AND id = ?')
      .run(label, Number(repeated), source, id);
  }

  setting(name: string): number {
    return Number(this.#db.prepare('SELECT value FROM settings WHERE name = ?').get(name)?.value ?? 0);
  }

  set(name: string, value: number): void {
    this.#db.prepare('INSERT INTO settings VALUES (?, ?) ON CONFLICT DO UPDATE SET value = excluded.value')
      .run(name, value);
  }

  budgets(): Budget[] {
    return this.#db.prepare('SELECT project, monthly_usd AS monthlyUsd FROM budgets ORDER BY project')
      .all() as unknown as Budget[];
  }

  /** Null removes the budget. A changed budget may alert again this month. */
  setBudget(project: string, monthlyUsd: number | null): void {
    this.#transaction(() => {
      this.#db.prepare('DELETE FROM alerts WHERE project = ?').run(project);
      if (monthlyUsd === null) this.#db.prepare('DELETE FROM budgets WHERE project = ?').run(project);
      else {
        this.#db.prepare('INSERT INTO budgets VALUES (?, ?) ON CONFLICT DO UPDATE SET monthly_usd = excluded.monthly_usd')
          .run(project, monthlyUsd);
      }
    });
  }

  /** True for the first caller only, so two running copies do not both alert. */
  claimAlert(project: string, month: string, level: number): boolean {
    return this.#db.prepare('INSERT INTO alerts VALUES (?, ?, ?) ON CONFLICT DO NOTHING')
      .run(project, month, level).changes === 1;
  }

  releaseAlert(project: string, month: string, level: number): void {
    this.#db.prepare('DELETE FROM alerts WHERE project = ? AND month = ? AND level = ?').run(project, month, level);
  }
}
