import { basename } from 'node:path';
import { WAIT_STEP, type TeamStore } from './store.ts';

export interface TeamReportOptions {
  /** Calendar days up to and including today. Null for all that is kept. */
  days: number | null;
  /** Null for everyone. The caller decides who may ask for that. */
  person: string | null;
  /** Repository. Null for every project, empty for work outside a repository. */
  project: string | null;
  now?: number;
}

const NO_PROJECT = 'No repository';

/** Everything the team dashboard shows, added up by the database. */
export function buildTeamReport(store: TeamStore, options: TeamReportOptions) {
  const now = options.now ?? Date.now();
  const today = store.dayOf(now);
  const shift = (day: string, by: number) => new Date(Date.parse(`${day}T00:00:00Z`) + by * 86_400_000).toISOString().slice(0, 10);
  const { person, project } = options;
  const mine = { person, project };
  const who = '($person IS NULL OR person = $person)';
  const first = options.days === null
    ? (store.db.prepare(`SELECT min(day) AS day FROM daily WHERE ${who}`).get({ person })?.day as string ?? today)
    : shift(today, 1 - options.days);
  const range = { ...mine, from: first, to: today };
  const where = `day BETWEEN $from AND $to AND ${who} AND ($project IS NULL OR project = $project)`;
  const all = (sql: string, values: object = range): any[] => store.db.prepare(sql).all(values as any);
  const nameOf = (path: string) => (path ? basename(path) : NO_PROJECT);

  const total = all(`
    SELECT coalesce(sum(usd), 0) AS cost, coalesce(sum(requests), 0) AS requests, count(DISTINCT session) AS sessions,
      coalesce(sum(without_cache_usd - usd), 0) AS cacheSavings, coalesce(sum(prompt_tokens), 0) AS promptTokens,
      coalesce(sum(cache_read_tokens), 0) AS cacheReadTokens, coalesce(sum(unpriced), 0) AS unpricedRequests,
      coalesce(sum(input_usd), 0) AS input, coalesce(sum(cache_write_usd), 0) AS cacheWrite,
      coalesce(sum(cache_read_usd), 0) AS cacheRead, coalesce(sum(output_usd), 0) AS output
    FROM daily WHERE ${where}`)[0];

  const byDay = Map.groupBy(all(`SELECT day, model, sum(usd) AS cost FROM daily WHERE ${where} GROUP BY day, model`), (r) => r.day);
  const daily = [];
  for (let day = first; day <= today; day = shift(day, 1)) {
    const rows = byDay.get(day) ?? [];
    daily.push({
      day, cost: rows.reduce((n, r) => n + r.cost, 0),
      models: Object.fromEntries(rows.map((r) => [r.model, r.cost])) as Record<string, number>,
    });
  }

  const group = (column: string) => all(`
    SELECT ${column} AS key, sum(usd) AS cost, sum(requests) AS requests, count(DISTINCT session) AS sessions,
      count(DISTINCT person) AS people, sum(unpriced) AS unpriced
    FROM daily WHERE ${where} GROUP BY ${column} ORDER BY cost DESC`);
  const counts = all(`SELECT person, project, kind, name, detail, sum(value) AS value FROM counts WHERE ${where} GROUP BY 1, 2, 3, 4, 5`);
  const sum = (match: (c: any) => boolean) => counts.reduce((n, c) => n + (match(c) ? c.value : 0), 0);
  const metric = (c: any, name: string, detail?: string) =>
    c.kind === 'metric' && c.name === name && (detail === undefined || c.detail === detail);

  const tools = [...Map.groupBy(counts.filter((c) => c.kind === 'tool'), (c) => c.name)].map(([name, items]) => {
    const of = (detail: string) => items.reduce((n, c) => n + (c.detail === detail ? c.value : 0), 0);
    const [failed, refusedByUser, refusedByRule] = [of('failed'), of('refused by user'), of('refused by rule')];
    return { name, calls: of('ok') + failed + refusedByUser + refusedByRule, failed, refusedByUser, refusedByRule };
  }).sort((a, b) => b.calls - a.calls);

  const waits = [...Map.groupBy(
    all(`SELECT model, step, sum(requests) AS requests FROM waits WHERE ${where} GROUP BY model, step ORDER BY model, step`), (r) => r.model,
  )].map(([model, steps]) => {
    const requests = steps.reduce((n, s) => n + s.requests, 0);
    const at = (share: number) => {
      let seen = 0;
      const step = steps.find((s) => (seen += s.requests) >= share * requests) ?? steps.at(-1);
      return WAIT_STEP ** step.step / 1000;
    };
    return { model, requests, typical: at(0.5), slow: at(0.95), slowest: at(1) };
  }).sort((a, b) => b.requests - a.requests);

  // Cursor names people by email and Copilot by GitHub name. Neither names a project.
  const charged = project !== null ? [] : all(`
    WITH owned AS (
      SELECT c.*, CASE c.source
        WHEN 'cursor' THEN (SELECT id FROM people WHERE email = c.who)
        ELSE (SELECT g.person FROM github_names g WHERE g.login = c.who) END AS person
      FROM charges c WHERE day BETWEEN $from AND $to)
    SELECT source, person, CASE WHEN person IS NULL THEN who END AS unmatched, model,
      sum(tokens) AS tokens, sum(used_usd) AS used, sum(charged_usd) AS charged
    FROM owned WHERE ${who} GROUP BY 1, 2, 3, 4`, { person, from: first, to: today });
  const chargesFor = (match: (c: any) => boolean, source: string) => {
    const rows = charged.filter((c) => c.source === source && match(c));
    return rows.length ? { used: rows.reduce((n, c) => n + c.used, 0), charged: rows.reduce((n, c) => n + c.charged, 0) } : null;
  };
  const copilot = project !== null ? [] : all(`
    SELECT g.person, sum(prompts) AS prompts, sum(suggestions) AS suggestions, sum(accepted) AS accepted,
      sum(lines_added) AS linesAdded, sum(lines_removed) AS linesRemoved, count(*) AS days
    FROM copilot_days d LEFT JOIN github_names g ON g.login = d.who
    WHERE day BETWEEN $from AND $to AND ${who} GROUP BY g.person`, { person, from: first, to: today });

  const costs = new Map(group('person').map((r) => [r.key, r]));
  const known = store.people();
  const people = known
    .filter((p) => (person === null || p.id === person))
    .map((p) => {
      const row = costs.get(p.id);
      const own = (name: string, detail?: string) => sum((c) => c.person === p.id && metric(c, name, detail));
      return {
        id: p.id, name: p.name, cost: row?.cost ?? 0, sessions: row?.sessions ?? 0,
        prompts: sum((c) => c.person === p.id && c.kind === 'prompt'),
        commits: own('commit.count'), pullRequests: own('pull_request.count'), lines: own('lines_of_code.count'),
        cursor: chargesFor((c) => c.person === p.id, 'cursor'), copilot: chargesFor((c) => c.person === p.id, 'copilot'),
      };
    })
    .filter((p) => p.cost || p.prompts || p.cursor || p.copilot)
    .sort((a, b) => b.cost - a.cost);

  const projects = group('project').map((r) => ({
    path: r.key, name: nameOf(r.key), cost: r.cost, sessions: r.sessions,
    people: r.people,
    commits: sum((c) => c.project === r.key && metric(c, 'commit.count')),
    pullRequests: sum((c) => c.project === r.key && metric(c, 'pull_request.count')),
    lines: sum((c) => c.project === r.key && metric(c, 'lines_of_code.count')),
  }));

  return {
    range: { from: first, to: today },
    total: { ...total, cacheReadShare: total.promptTokens ? total.cacheReadTokens / total.promptTokens : 0 },
    parts: [
      { name: 'Cache reads', cost: total.cacheRead }, { name: 'Cache writes', cost: total.cacheWrite },
      { name: 'Output', cost: total.output }, { name: 'Uncached input', cost: total.input },
    ],
    daily,
    models: group('model').map((r) => ({ model: r.key, cost: r.cost, requests: r.requests, priced: !r.unpriced })),
    apps: group('app').map((r) => ({ name: r.key || 'Unknown app', cost: r.cost, sessions: r.sessions })),
    projects,
    people,
    tools,
    waits,
    activity: {
      prompts: sum((c) => c.kind === 'prompt'), compactions: sum((c) => c.kind === 'compaction'),
      linesAdded: sum((c) => metric(c, 'lines_of_code.count', 'added')), linesRemoved: sum((c) => metric(c, 'lines_of_code.count', 'removed')),
      commits: sum((c) => metric(c, 'commit.count')), pullRequests: sum((c) => metric(c, 'pull_request.count')),
    },
    otherTools: (['cursor', 'copilot'] as const).map((source) => ({
      source, total: chargesFor(() => true, source),
      models: [...Map.groupBy(charged.filter((c) => c.source === source), (c) => c.model)]
        .map(([model, rows]) => ({
          model, tokens: rows.reduce((n, c) => n + c.tokens, 0),
          used: rows.reduce((n, c) => n + c.used, 0), charged: rows.reduce((n, c) => n + c.charged, 0),
        })).sort((a, b) => b.used - a.used),
      unmatched: [...new Set(charged.filter((c) => c.source === source && c.unmatched).map((c) => c.unmatched as string))].sort(),
    })),
    copilotActivity: copilot.map((c) => ({ ...c, name: known.find((p) => p.id === c.person)?.name ?? 'Not matched' })),
    // Not narrowed by the project filter, so colours and menu entries stay put.
    allModels: all(`SELECT model FROM daily WHERE ${who} GROUP BY model ORDER BY min(day), model`, { person }).map((r) => r.model as string),
    allProjects: all(`SELECT DISTINCT project FROM daily WHERE ${who} ORDER BY project`, { person })
      .map((r) => ({ path: r.project as string, name: nameOf(r.project) })),
  };
}

export type TeamReport = ReturnType<typeof buildTeamReport>;
