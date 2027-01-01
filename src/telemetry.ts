import type { UsageRequest } from './types.ts';

/** Claude Code metrics worth keeping, by their exported name. */
const METRICS = new Set([
  'claude_code.lines_of_code.count',
  'claude_code.commit.count',
  'claude_code.pull_request.count',
  'claude_code.code_edit_tool.decision',
  'claude_code.active_time.total',
]);

const DELTA = 1;

export interface Metric {
  name: string;
  /** What was counted: `added`, `user`, or `<decision>:<who decided>` for edits. Empty when there is one kind. */
  kind: string;
  sessionId: string;
  /** Start and end of the interval the value covers, ISO 8601. */
  start: string;
  end: string;
  value: number;
}

/** A request known from telemetry. Its project and app come from the session's transcript. */
export type TelemetryRequest = Omit<UsageRequest, 'project' | 'app' | 'agentId'> & {
  /** How long the request took, in milliseconds. */
  duration: number | null;
};

type Attributes = Record<string, unknown>;

export function attributes(list: any[] | undefined): Attributes {
  return Object.fromEntries(
    (list ?? []).map(({ key, value }) => [key, value?.stringValue ?? value?.intValue ?? value?.doubleValue ?? value?.boolValue]),
  );
}

/** Counts can arrive as numbers or strings. */
export const number = (value: unknown) => Number(value ?? 0) || 0;
export const text = (value: unknown) => String(value ?? '');
export const time = (nanoseconds: unknown) => new Date(Number(BigInt(text(nanoseconds) || 0) / 1_000_000n)).toISOString();

/** The events in an OTLP/JSON logs export. */
export function* logEvents(body: any): Generator<{ a: Attributes; timestamp: string }> {
  for (const resource of body.resourceLogs ?? []) {
    for (const scope of resource.scopeLogs ?? []) {
      for (const record of scope.logRecords ?? []) {
        const a = attributes(record.attributes);
        const timestamp = a['event.timestamp']
          ? new Date(text(a['event.timestamp'])).toISOString() : time(record.timeUnixNano);
        yield { a, timestamp };
      }
    }
  }
}

/** An id for an event that has none of its own. */
export const eventId = (a: Attributes) => `${a['session.id']}:${a['event.timestamp']}:${a['event.sequence']}`;

export function requestOf(a: Attributes, timestamp: string): TelemetryRequest {
  const cacheWrite1h = number(a.cache_creation_1h_tokens);
  return {
    id: text(a.request_id || a.client_request_id || eventId(a)),
    requestId: a.request_id ? text(a.request_id) : null,
    sessionId: text(a['session.id']),
    timestamp,
    model: text(a.model),
    input: number(a.input_tokens),
    cacheWrite5m: number(a.cache_creation_tokens) - cacheWrite1h,
    cacheWrite1h,
    cacheRead: number(a.cache_read_tokens),
    output: number(a.output_tokens),
    webSearches: 0,
    fast: a.speed === 'fast',
    usOnly: false,
    duration: number(a.duration_ms) || null,
  };
}

/** Reads the API requests out of an OTLP/JSON logs export. Other events are ignored. */
export function parseLogs(body: any): TelemetryRequest[] {
  return [...logEvents(body)]
    .filter(({ a }) => a['event.name'] === 'api_request')
    .map(({ a, timestamp }) => requestOf(a, timestamp));
}

/** Reads activity counts out of an OTLP/JSON metrics export. */
export function parseMetrics(body: any): (Metric & { repository: string })[] {
  // Points that differ only in detail we drop, such as language, are added up.
  const merged = new Map<string, Metric & { repository: string }>();
  for (const resource of body.resourceMetrics ?? []) {
    for (const scope of resource.scopeMetrics ?? []) {
      for (const metric of scope.metrics ?? []) {
        if (!METRICS.has(metric.name) || !metric.sum) continue;
        if (metric.sum.aggregationTemporality !== DELTA) {
          throw new TypeError('Only delta metrics are supported. Unset OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE.');
        }
        for (const point of metric.sum.dataPoints ?? []) {
          const a = attributes(point.attributes);
          const found = {
            name: metric.name,
            kind: a.decision ? `${a.decision}:${text(a.source).startsWith('user') ? 'user' : 'auto'}` : text(a.type),
            sessionId: text(a['session.id']),
            start: time(point.startTimeUnixNano),
            end: time(point.timeUnixNano),
            value: number(point.asDouble ?? point.asInt),
            repository: text(a['vcs.repository.url.full']),
          };
          const key = JSON.stringify([found.name, found.kind, found.sessionId, found.start, found.end]);
          const earlier = merged.get(key);
          if (earlier) earlier.value += found.value;
          else merged.set(key, found);
        }
      }
    }
  }
  return [...merged.values()];
}
