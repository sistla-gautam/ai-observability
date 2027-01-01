import { basename } from 'node:path';
import { budgetStatus } from './budget.ts';
import { rewrites } from './cache.ts';
import { LABELS, NO_COMMIT_EXPECTED } from './labels.ts';
import { MODELS, costOf, hasFastMode, normalizeModel } from './pricing.ts';
import type {
  Budget, StoredEvent, StoredMetric, StoredPrompt, StoredRequest, StoredServer, StoredToolCall,
} from './store.ts';

export interface ReportOptions {
  /** Number of calendar days up to and including today. Null for all time. */
  days: number | null;
  /** Project path. Null for every project. */
  project: string | null;
  /** IANA time zone that decides which day a request falls on. */
  timeZone: string;
  /** Model to price the same tokens on. */
  compare?: string | null;
  now?: Date;
}

const sum = <T>(items: T[], value: (item: T) => number) => items.reduce((n, item) => n + value(item), 0);

function countUp(counts: Map<string, number>, key: string): number {
  const n = (counts.get(key) ?? 0) + 1;
  counts.set(key, n);
  return n;
}

function shiftDay(day: string, by: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + by);
  return date.toISOString().slice(0, 10);
}

export interface Usage {
  requests: StoredRequest[];
  toolCalls: StoredToolCall[];
  metrics: StoredMetric[];
  prompts: StoredPrompt[];
  events: StoredEvent[];
  servers: StoredServer[];
  budgets: Budget[];
  labelling: { on: boolean; costUsd: number };
}

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/** How far into a session a request came, by its number. */
const STAGES: [name: string, upTo: number][] = [
  ['1 to 10', 10], ['11 to 25', 25], ['26 to 50', 50], ['51 to 100', 100], ['101 to 200', 200], ['Over 200', Infinity],
];

const sessionKey = (r: { source: string; sessionId: string }) => `${r.source}/${r.sessionId}`;

/** The name people know a server by: connectors are otherwise named by an id. */
function serverName(name: string, labels: Map<string, string>): string {
  const label = labels.get(name);
  if (label) return label;
  if (/^[0-9a-f]{8}-[0-9a-f-]{27}$/.test(name)) return `Unnamed connector ${name.slice(0, 8)}`;
  return name.replace(/^claude_ai_/, '').replaceAll('_', ' ');
}

/** The prompt each request was working on: the latest one before it in its session. */
function promptOfRequests(requests: StoredRequest[], prompts: StoredPrompt[]): Map<StoredRequest, StoredPrompt> {
  const result = new Map<StoredRequest, StoredPrompt>();
  const bySession = Map.groupBy(prompts, sessionKey);
  for (const [key, items] of Map.groupBy(requests, sessionKey)) {
    const asked = bySession.get(key) ?? [];
    let next = 0;
    for (const r of items) {
      while (next < asked.length && asked[next]!.timestamp <= r.timestamp) next++;
      if (next) result.set(r, asked[next - 1]!);
    }
  }
  return result;
}

/** Everything the dashboard shows, for one filter selection. */
export function buildReport(usage: Usage, options: ReportOptions) {
  const { requests, toolCalls, metrics, prompts, events, servers, budgets, labelling } = usage;
  const format = new Intl.DateTimeFormat('en-CA', {
    timeZone: options.timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  });
  const today = format.format(options.now ?? new Date());
  const promptOf = promptOfRequests(requests, prompts);
  const compactionTimes = new Map([...Map.groupBy(events.filter((e) => e.kind === 'compaction'), sessionKey)]
    .map(([key, items]) => [key, items.map((e) => Date.parse(e.timestamp))]));
  const rewritten = rewrites(requests, compactionTimes);
  const positions = new Map<string, number>();
  const all = requests.map((r) => ({
    ...r,
    model: normalizeModel(r.model),
    day: format.format(new Date(r.timestamp)),
    cost: costOf(r),
    prompt: promptOf.get(r) ?? null,
    rewritten: rewritten.get(r) ?? { afterPause: 0, otherReason: 0 },
    /** Its number in the main conversation. Null for subagents and background requests. */
    position: r.agentId || r.background ? null : countUp(positions, sessionKey(r)),
  }));
  const dayOf = (timestamp: string) => format.format(new Date(timestamp));

  const firstDay = options.days === null ? (all[0]?.day ?? today) : shiftDay(today, 1 - options.days);
  const inRange = all.filter((r) => r.day >= firstDay && r.day <= today);
  const rows = inRange.filter((r) => options.project === null || r.project === options.project);
  const usd = (items: typeof rows) => sum(items, (r) => r.cost?.total ?? 0);
  const part = (key: 'input' | 'cacheWrite' | 'cacheRead' | 'output' | 'webSearch') =>
    sum(rows, (r) => r.cost?.[key] ?? 0);

  const total = usd(rows);
  const byDay = Map.groupBy(rows, (r) => r.day);
  const daily = [];
  for (let day = firstDay; day <= today; day = shiftDay(day, 1)) {
    const items = byDay.get(day) ?? [];
    const models: Record<string, number> = {};
    for (const [model, group] of Map.groupBy(items, (r) => r.model)) models[model] = usd(group);
    daily.push({ day, cost: usd(items), models });
  }

  const requestOf = new Map(all.map((r) => [`${r.source}/${r.id}`, r]));
  const allCalls = toolCalls.flatMap((t) => {
    const request = requestOf.get(`${t.source}/${t.requestId}`);
    return request && (options.project === null || request.project === options.project) ? [{ ...t, request }] : [];
  });
  const calls = allCalls.filter((t) => t.request.day >= firstDay && t.request.day <= today);
  const tools = [...Map.groupBy(calls, (t) => t.name)].map(([name, items]) => ({
    name,
    calls: items.length,
    failed: items.filter((c) => c.failed && !c.refusedBy).length,
    refusedByUser: items.filter((c) => c.refusedBy === 'user').length,
    refusedByRule: items.filter((c) => c.refusedBy === 'rule').length,
  }));
  const results = (items: typeof calls) => ({
    commits: items.filter((c) => c.result === 'commit').length,
    pullRequests: items.filter((c) => c.result === 'pull_request').length,
  });

  const labels = new Map(servers.flatMap((s) => (s.label ? [[s.name, s.label] as const] : [])));
  const sessionsInRows = new Set(rows.map(sessionKey));
  const serverRows = new Map<string, { name: string; calls: number; problems: number; sessions: Set<string> }>();
  const serverRow = (name: string) => {
    const shown = serverName(name, labels);
    const row = serverRows.get(shown) ?? { name: shown, calls: 0, problems: 0, sessions: new Set<string>() };
    serverRows.set(shown, row);
    return row;
  };
  for (const s of servers) if (sessionsInRows.has(sessionKey(s))) serverRow(s.name).sessions.add(sessionKey(s));
  for (const c of calls) {
    const name = c.name.match(/^mcp__(.+?)__/)?.[1];
    if (!name) continue;
    const row = serverRow(name);
    row.calls++;
    if (c.failed) row.problems++;
    row.sessions.add(sessionKey(c.request));
  }

  const projects = [...Map.groupBy(rows, (r) => r.project)].map(([path, items]) => ({
    path, name: basename(path) || path, cost: usd(items),
    sessions: new Set(items.map((r) => `${r.source}/${r.sessionId}`)).size,
  }));

  const apps = [...Map.groupBy(rows, (r) => r.app ?? 'Unknown app')].map(([name, items]) => ({
    name, cost: usd(items),
    sessions: new Set(items.map((r) => `${r.source}/${r.sessionId}`)).size,
  }));

  const models = [...Map.groupBy(rows, (r) => r.model)].map(([model, items]) => ({
    model, cost: usd(items), requests: items.length, priced: items.every((r) => r.cost),
  }));

  const callsBySession = Map.groupBy(calls, (c) => sessionKey(c.request));
  const writeCost = (items: typeof rows, tokens: (r: (typeof rows)[number]) => number) => sum(items, (r) => {
    const written = r.cacheWrite5m + r.cacheWrite1h;
    return written && r.cost ? (r.cost.cacheWrite * tokens(r)) / written : 0;
  });
  const cacheOf = (items: typeof rows) => {
    const cost = sum(items, (r) => r.cost?.cacheWrite ?? 0);
    const afterPause = writeCost(items, (r) => r.rewritten.afterPause);
    const otherReason = writeCost(items, (r) => r.rewritten.otherReason);
    return { cost, afterPause, otherReason, newContent: cost - afterPause - otherReason };
  };
  const outcomeOf = (items: typeof rows, made: { commits: number; pullRequests: number }) => {
    if (made.commits || made.pullRequests) return 'commit';
    const asked = new Set(items.flatMap((r) => (r.prompt ? [r.prompt.label] : [])));
    return asked.size && [...asked].every((label) => label && NO_COMMIT_EXPECTED.has(label)) ? 'no work expected' : 'no commit';
  };
  const sessions = [...Map.groupBy(rows, sessionKey)].map(([key, items]) => ({
    key,
    ...results(callsBySession.get(key) ?? []),
    outcome: outcomeOf(items, results(callsBySession.get(key) ?? [])),
    seconds: (Date.parse(items.at(-1)!.timestamp) - Date.parse(items[0]!.timestamp)) / 1000,
    compactions: (compactionTimes.get(key) ?? [])
      .filter((t) => dayOf(new Date(t).toISOString()) >= firstDay && dayOf(new Date(t).toISOString()) <= today).length,
    cache: cacheOf(items),
    title: items[0]!.title,
    projects: [...new Set(items.map((r) => basename(r.project) || r.project))],
    lastActive: items.at(-1)!.timestamp,
    requests: items.length,
    cost: usd(items),
    subagentCost: usd(items.filter((r) => r.agentId)),
  }));

  const metricRows = metrics.filter((m) => {
    const day = format.format(new Date(m.end));
    return day >= firstDay && day <= today && (options.project === null || m.project === options.project);
  });
  const counted = (name: string, kind = '') =>
    sum(metricRows.filter((m) => m.name === `claude_code.${name}` && m.kind === kind), (m) => m.value);
  const background = rows.filter((r) => r.background);

  const outcomes = (['commit', 'no commit', 'no work expected'] as const).map((outcome) => {
    const items = sessions.filter((s) => s.outcome === outcome);
    return { outcome, sessions: items.length, cost: sum(items, (s) => s.cost) };
  });

  // A prompt belongs to the project its first request worked in.
  const projectOfPrompt = new Map<StoredPrompt, string>();
  for (const r of all) if (r.prompt && !projectOfPrompt.has(r.prompt)) projectOfPrompt.set(r.prompt, r.project);
  const askedPrompts = prompts.map((p) => ({ ...p, day: dayOf(p.timestamp), project: projectOfPrompt.get(p) ?? null }))
    .filter((p) => p.day <= today && (options.project === null || p.project === options.project));
  const promptRows = askedPrompts.filter((p) => p.day >= firstDay);
  const work = [...LABELS, null].map((label) => ({
    label,
    prompts: promptRows.filter((p) => p.label === label).length,
    cost: usd(rows.filter((r) => (r.prompt?.label ?? null) === label)),
  })).filter((w) => w.prompts || w.cost);

  const ownEvents = events.map((e) => ({ ...e, day: dayOf(e.timestamp) }))
    .filter((e) => options.project === null || e.project === options.project);
  const mondayOf = (day: string) => shiftDay(day, -((new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7));
  const rework = [];
  for (let week = mondayOf(firstDay); week <= today; week = shiftDay(week, 7)) {
    const within = (day: string) => day >= firstDay && day <= today && day >= week && day < shiftDay(week, 7);
    const typed = promptRows.filter((p) => !p.relayed && within(p.day));
    rework.push({
      week,
      prompts: typed.length,
      refused: calls.filter((c) => c.refusedBy === 'user' && within(c.request.day)).length,
      interrupted: ownEvents.filter((e) => e.kind === 'interruption' && within(e.day)).length,
      repeated: typed.filter((p) => p.repeated).length,
      labelled: typed.filter((p) => p.label).length,
    });
  }

  const growth = STAGES.map(([name, upTo], i) => {
    const items = rows.filter((r) => r.position && r.position <= upTo && r.position > (STAGES[i - 1]?.[1] ?? 0));
    return { name, requests: items.length, costPerRequest: items.length ? usd(items) / items.length : 0 };
  }).filter((s) => s.requests);

  const clock = new Intl.DateTimeFormat('en-US', {
    timeZone: options.timeZone, weekday: 'short', hour: '2-digit', hourCycle: 'h23',
  });
  const busy = WEEKDAYS.map((day) => ({ day, hours: Array<number>(24).fill(0) }));
  for (const r of rows) {
    const at = Object.fromEntries(clock.formatToParts(new Date(r.timestamp)).map((p) => [p.type, p.value]));
    busy[WEEKDAYS.indexOf(at.weekday!)]!.hours[Number(at.hour)]!++;
  }

  // Lines are only known for sessions that sent telemetry, so only their cost is divided by lines.
  const withTelemetry = new Set(metrics.map(sessionKey));
  const perResult = [...Map.groupBy(rows, (r) => r.project)].map(([path, items]) => {
    const made = results(calls.filter((c) => c.request.project === path));
    const cost = usd(items);
    const lines = sum(metricRows.filter((m) => m.project === path && m.name === 'claude_code.lines_of_code.count'), (m) => m.value);
    return {
      name: basename(path) || path, cost, ...made, lines,
      perCommit: made.commits ? cost / made.commits : null,
      perPullRequest: made.pullRequests ? cost / made.pullRequests : null,
      per100Lines: lines ? (usd(items.filter((r) => withTelemetry.has(sessionKey(r)))) / lines) * 100 : null,
    };
  });

  const model = options.compare ?? null;
  const priced = rows.filter((r) => r.cost);
  const onModel = (r: (typeof rows)[number]) => costOf({ ...r, model: model!, fast: r.fast && hasFastMode(model!) })?.total ?? 0;
  const comparison = model && MODELS.includes(model) ? {
    model,
    projects: [...Map.groupBy(priced, (r) => r.project)].map(([path, items]) => ({
      name: basename(path) || path, cost: usd(items), other: sum(items, onModel),
    })).sort((a, b) => b.cost - a.cost),
  } : null;

  const waits = [...Map.groupBy(rows.filter((r) => r.duration), (r) => r.model)].map(([name, items]) => {
    const seconds = items.map((r) => r.duration! / 1000).sort((a, b) => a - b);
    const at = (share: number) => seconds[Math.ceil(share * seconds.length) - 1]!;
    return { model: name, requests: seconds.length, typical: at(0.5), slow: at(0.95), slowest: seconds.at(-1)! };
  });

  // The last seven days whatever the period filter says, beside the seven before.
  const weekOf = (to: string) => {
    const from = shiftDay(to, -6);
    const within = (day: string) => day >= from && day <= to;
    const items = all.filter((r) => within(r.day) && (options.project === null || r.project === options.project));
    const [topSession] = [...Map.groupBy(items, sessionKey).values()]
      .map((s) => ({ title: s[0]!.title, cost: usd(s) })).sort((a, b) => b.cost - a.cost);
    return {
      from, to, cost: usd(items),
      sessions: new Set(items.map(sessionKey)).size,
      prompts: askedPrompts.filter((p) => !p.relayed && within(p.day)).length,
      ...results(allCalls.filter((c) => within(c.request.day))),
      projects: [...Map.groupBy(items, (r) => r.project)]
        .map(([path, group]) => ({ name: basename(path) || path, cost: usd(group) }))
        .sort((a, b) => b.cost - a.cost).slice(0, 3),
      topSession: topSession ?? null,
    };
  };

  const prompt = sum(rows, (r) => r.input + r.cacheWrite5m + r.cacheWrite1h + r.cacheRead);
  const byCost = (a: { cost: number }, b: { cost: number }) => b.cost - a.cost;
  return {
    range: { from: firstDay, to: today },
    total: {
      cost: total,
      requests: rows.length,
      sessions: sessions.length,
      cacheSavings: sum(rows, (r) => (r.cost ? r.cost.withoutCache - r.cost.total : 0)),
      cacheReadShare: prompt ? sum(rows, (r) => r.cacheRead) / prompt : 0,
      subagentCost: usd(rows.filter((r) => r.agentId)),
      backgroundRequests: background.length,
      backgroundCost: usd(background),
      unpricedRequests: rows.filter((r) => !r.cost).length,
    },
    parts: [
      { name: 'Cache reads', cost: part('cacheRead') },
      { name: 'Cache writes', cost: part('cacheWrite') },
      { name: 'Output', cost: part('output') },
      { name: 'Uncached input', cost: part('input') },
      { name: 'Web searches', cost: part('webSearch') },
    ],
    daily,
    models: models.sort(byCost),
    projects: projects.sort(byCost),
    apps: apps.sort(byCost),
    tools: tools.sort((a, b) => b.calls - a.calls),
    sessions: sessions.sort(byCost).slice(0, 25),
    cache: {
      ...cacheOf(rows),
      sessions: sessions.filter((s) => s.cache.cost > 0).sort((a, b) => b.cache.cost - a.cache.cost).slice(0, 10)
        .map(({ title, cache }) => ({ title, ...cache })),
    },
    work,
    labelling: { ...labelling, waiting: prompts.filter((p) => !p.label).length },
    outcomes,
    servers: [...serverRows.values()].map((s) => ({ ...s, sessions: s.sessions.size }))
      .sort((a, b) => b.calls - a.calls || b.sessions - a.sessions),
    rework,
    growth,
    busy,
    perResult: perResult.sort(byCost),
    comparison,
    waits: waits.sort((a, b) => b.requests - a.requests),
    week: { current: weekOf(today), previous: weekOf(shiftDay(today, -7)) },
    budgets: budgetStatus(budgets, requests, options.timeZone, options.now),
    // Null until telemetry has been received, so the dashboard does not show zeros it never measured.
    activity: metrics.length ? {
      linesAdded: counted('lines_of_code.count', 'added'),
      linesRemoved: counted('lines_of_code.count', 'removed'),
      commits: counted('commit.count'),
      pullRequests: counted('pull_request.count'),
      editsAccepted: counted('code_edit_tool.decision', 'accept:user'),
      editsRejected: counted('code_edit_tool.decision', 'reject:user'),
      editsAutomatic: counted('code_edit_tool.decision', 'accept:auto') + counted('code_edit_tool.decision', 'reject:auto'),
      userSeconds: counted('active_time.total', 'user'),
      agentSeconds: counted('active_time.total', 'cli'),
    } : null,
    // Not narrowed by the filters, so colours and menu entries stay put.
    pricedModels: MODELS,
    allModels: [...new Set(all.map((r) => r.model))],
    allProjects: [...new Set(all.map((r) => r.project))].sort(),
  };
}

export type Report = ReturnType<typeof buildReport>;
