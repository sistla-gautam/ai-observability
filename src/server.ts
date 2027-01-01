import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { MODELS } from './pricing.ts';
import { buildReport, type Usage } from './report.ts';
import type { Store } from './store.ts';
import { parseLogs, parseMetrics } from './telemetry.ts';

const FILES: Record<string, [file: string, type: string]> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/ui.js': ['ui.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);

const MAX_BODY_BYTES = 10 * 1024 * 1024;

export const isLoopback = (host: string) => LOOPBACK.has(host);

const digest = (text: string) => createHash('sha256').update(text).digest();

function isAllowed(request: IncomingMessage, password: string | undefined): boolean {
  if (!password) {
    // Without a password only this machine may ask. Checking the name as well
    // stops a web page from reaching us through a domain pointed at 127.0.0.1.
    const name = (request.headers.host ?? '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
    return isLoopback(name);
  }
  const [scheme, value] = (request.headers.authorization ?? '').split(' ');
  if (scheme?.toLowerCase() !== 'basic' || !value) return false;
  const given = Buffer.from(value, 'base64').toString('utf8').replace(/^[^:]*:/, '');
  return timingSafeEqual(digest(given), digest(password));
}

/** Returns null when the body is too large. */
async function readBody(request: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Everything stored, ready for a report. */
export const usageIn = (store: Store): Usage => ({
  requests: store.requests(), toolCalls: store.toolCalls(), metrics: store.metrics(),
  prompts: store.prompts(), events: store.events(), servers: store.servers(), budgets: store.budgets(),
  labelling: { on: store.setting('label_prompts') === 1, costUsd: store.setting('labelling_usd') },
});

const isJson = (request: IncomingMessage) => /^application\/json\b/i.test(request.headers['content-type'] ?? '');

export function createApp(store: Store, password?: string): Server {
  return createServer(async (request, response) => {
    const send = (status: number, type: string, body: string | Buffer, headers = {}) =>
      response
        .writeHead(status, {
          'content-type': type,
          'cache-control': 'no-store',
          'content-security-policy': "default-src 'self'; frame-ancestors 'none'",
          'x-content-type-options': 'nosniff',
          ...headers,
        })
        .end(body);
    const fail = (status: number, message: string, headers = {}) =>
      send(status, 'application/json', JSON.stringify({ error: message }), headers);

    try {
      if (!isAllowed(request, password)) {
        return password
          ? fail(401, 'Password required', { 'www-authenticate': 'Basic realm="AI observability", charset="UTF-8"' })
          : fail(403, 'Only available on this machine');
      }
      const url = new URL(request.url ?? '/', 'http://localhost');
      if (url.pathname === '/v1/logs' || url.pathname === '/v1/metrics') {
        if (request.method !== 'POST') return fail(405, 'Only POST is supported', { allow: 'POST' });
        // Requiring JSON also keeps other web pages out: a browser will not send it across sites unasked.
        if (!isJson(request)) {
          return fail(415, 'Set OTEL_EXPORTER_OTLP_PROTOCOL to http/json');
        }
        const text = await readBody(request);
        if (text === null) return fail(413, 'Too large', { connection: 'close' });
        try {
          const body = JSON.parse(text);
          if (url.pathname === '/v1/logs') store.saveTelemetry('claude-code', parseLogs(body), []);
          else store.saveTelemetry('claude-code', [], parseMetrics(body));
        } catch (error) {
          if (!(error instanceof SyntaxError || error instanceof TypeError || error instanceof RangeError)) throw error;
          console.error(`Telemetry not understood: ${error.message}`);
          return fail(400, error.message);
        }
        return send(200, 'application/json', '{}');
      }
      if (url.pathname === '/api/budget') {
        if (request.method !== 'PUT') return fail(405, 'Only PUT is supported', { allow: 'PUT' });
        if (!isJson(request)) return fail(415, 'Send JSON');
        const text = await readBody(request);
        if (text === null) return fail(413, 'Too large', { connection: 'close' });
        let body: any;
        try {
          body = JSON.parse(text);
        } catch {
          return fail(400, 'Not valid JSON');
        }
        const project = body?.project ?? '', limit = body?.monthlyUsd ?? null;
        if (typeof project !== 'string' || (project && !store.requests().some((r) => r.project === project))) {
          return fail(400, 'Unknown project');
        }
        if (limit !== null && !(typeof limit === 'number' && limit > 0 && limit <= 1e6)) {
          return fail(400, 'The limit must be more than 0');
        }
        store.setBudget(project, limit);
        return send(200, 'application/json', '{}');
      }
      if (request.method !== 'GET') return fail(405, 'Only GET is supported', { allow: 'GET' });

      if (url.pathname === '/api/report') {
        const daysText = url.searchParams.get('days') ?? '30';
        const days = daysText === 'all' ? null : Number(daysText);
        if (days !== null && (!Number.isInteger(days) || days < 1 || days > 3650)) {
          return fail(400, 'days must be "all" or a whole number from 1 to 3650');
        }
        const timeZone = url.searchParams.get('tz') || 'UTC';
        try {
          new Intl.DateTimeFormat('en', { timeZone });
        } catch {
          return fail(400, 'tz must be an IANA time zone');
        }
        const project = url.searchParams.get('project') || null;
        const compare = url.searchParams.get('compare') || null;
        if (compare && !MODELS.includes(compare)) return fail(400, 'compare must be a model with a known price');
        const report = buildReport(usageIn(store), { days, project, timeZone, compare });
        return send(200, 'application/json', JSON.stringify(report));
      }

      const file = FILES[url.pathname];
      if (!file) return fail(404, 'Not found');
      send(200, file[1], await readFile(new URL(`../public/${file[0]}`, import.meta.url)));
    } catch (error) {
      console.error(error);
      if (!response.headersSent) fail(500, 'Something went wrong. See the server log.');
    }
  });
}
