import { APPS } from '../sources/claude-code.ts';
import { eventId, logEvents, parseMetrics, requestOf, text, type TelemetryRequest } from '../telemetry.ts';

export interface TeamRequest extends TelemetryRequest {
  project: string;
  app: string;
}

/** Something counted per day, such as a tool call or lines added. */
export interface Count {
  /** The same for a retry of the same export, so it is only counted once. */
  id: string;
  timestamp: string;
  kind: 'tool' | 'prompt' | 'compaction' | 'metric';
  /** Tool or metric name. */
  name: string;
  /** For tools: ok, failed, refused by user, refused by rule. For metrics: what was counted. */
  detail: string;
  project: string;
  value: number;
}

/** `https://github.com/acme/site` -> `github.com/acme/site`. Two people in one repository share a project. */
const projectOf = (url: string) => url.replace(/^\w+:\/\/(?:[^/@]*@)?/, '').replace(/\.git$/, '').toLowerCase();

const appOf = (entrypoint: string) =>
  APPS[entrypoint] ?? (entrypoint.startsWith('sdk-') ? 'Agent SDK' : entrypoint);

/**
 * Takes the numbers out of a logs export. Only the fields named here are read,
 * so prompt text, commands or file names are dropped even when a laptop sends them.
 */
export function readLogs(body: any): { requests: TeamRequest[]; counts: Count[] } {
  const requests: TeamRequest[] = [];
  const counts: Count[] = [];
  for (const { a, timestamp } of logEvents(body)) {
    const project = projectOf(text(a['vcs.repository.url.full']));
    const count = (kind: Count['kind'], id: unknown, name = '', detail = '') =>
      counts.push({ id: `${kind}:${id || eventId(a)}`, timestamp, kind, name, detail, project, value: 1 });
    switch (a['event.name']) {
      case 'api_request':
        requests.push({ ...requestOf(a, timestamp), project, app: appOf(text(a['app.entrypoint'])) });
        break;
      case 'tool_result':
        count('tool', a.tool_use_id, text(a.tool_name), text(a.success) === 'true' ? 'ok' : 'failed');
        break;
      case 'tool_decision':
        // An accepted call is counted by its result.
        if (a.decision === 'reject') {
          count('tool', a.tool_use_id, text(a.tool_name), text(a.source).startsWith('user') ? 'refused by user' : 'refused by rule');
        }
        break;
      case 'user_prompt':
        count('prompt', a['message.uuid']);
        break;
      case 'compaction':
        if (text(a.success) !== 'false') count('compaction', '');
        break;
    }
  }
  return { requests, counts };
}

export function readMetrics(body: any): Count[] {
  return parseMetrics(body).map((m) => ({
    id: `metric:${JSON.stringify([m.name, m.kind, m.sessionId, m.start, m.end, m.repository])}`,
    timestamp: m.end, kind: 'metric', name: m.name.replace('claude_code.', ''), detail: m.kind,
    project: projectOf(m.repository), value: m.value,
  }));
}
