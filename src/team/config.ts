import { readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export interface TeamConfig {
  company: string;
  /** Address people use, such as `https://ai.example.com`. */
  publicUrl: string;
  listen: { host: string; port: number };
  /** Set when a proxy in front of this server handles HTTPS. */
  behindProxy: boolean;
  tls: { cert: string; key: string } | null;
  database: string;
  /** Decides which day a request falls on, for everyone. */
  timeZone: string;
  retentionDays: number;
  google: { clientId: string; clientSecret: string; domain: string };
  /** Emails that are always admins. */
  admins: string[];
  cursor: { apiKey: string } | null;
  copilot: { organization: string; token: string } | null;
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export class ConfigError extends Error {}

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new ConfigError(message);
}

/** Fills in defaults, and refuses anything that would expose the company's usage. */
export function parseConfig(raw: any, folder: string): TeamConfig {
  const need = (value: unknown, name: string) => {
    check(typeof value === 'string' && value.trim(), `Set "${name}"`);
    return value.trim();
  };
  check(raw && typeof raw === 'object', 'The settings file must hold a JSON object');
  let url: URL;
  try {
    url = new URL(need(raw.publicUrl, 'publicUrl'));
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError('"publicUrl" must be a full address, such as https://ai.example.com');
  }
  check(url.pathname === '/' && !url.search, '"publicUrl" must not have a path');
  const listen = { host: raw.listen?.host ?? '127.0.0.1', port: raw.listen?.port ?? 4318 };
  check(Number.isInteger(listen.port) && listen.port >= 0 && listen.port < 65536, '"listen.port" must be a port number');
  const tls = raw.tls ? { cert: resolve(folder, need(raw.tls.cert, 'tls.cert')), key: resolve(folder, need(raw.tls.key, 'tls.key')) } : null;
  const behindProxy = raw.behindProxy === true;
  // Sign-ins and keys cross the network, so plain HTTP is for trying it out on one machine only.
  check(url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.has(url.hostname)),
    '"publicUrl" must start with https:// unless it is this machine');
  check(LOOPBACK.has(listen.host) || tls || behindProxy,
    `Refusing to listen on ${listen.host} without HTTPS. Set "tls", or set "behindProxy" to true if a proxy adds it`);
  const domain = need(raw.google?.domain, 'google.domain').toLowerCase();
  check(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain), '"google.domain" must be a domain, such as example.com');
  check(Array.isArray(raw.admins) && raw.admins.length && raw.admins.every((a: unknown) => typeof a === 'string'),
    'Set "admins" to a list with at least one email');
  const timeZone = raw.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  try {
    new Intl.DateTimeFormat('en', { timeZone });
  } catch {
    throw new ConfigError('"timeZone" must be an IANA name, such as Asia/Kolkata');
  }
  const retentionDays = raw.retentionDays ?? 365;
  check(Number.isInteger(retentionDays) && retentionDays >= 1, '"retentionDays" must be a whole number of days');
  return {
    company: raw.company ? need(raw.company, 'company') : domain,
    publicUrl: url.origin, listen, behindProxy, tls, timeZone, retentionDays,
    database: resolve(folder, raw.database ?? 'data/team.db'),
    google: { clientId: need(raw.google.clientId, 'google.clientId'), clientSecret: need(raw.google.clientSecret, 'google.clientSecret'), domain },
    admins: raw.admins.map((a: string) => a.trim().toLowerCase()),
    cursor: raw.cursor ? { apiKey: need(raw.cursor.apiKey, 'cursor.apiKey') } : null,
    copilot: raw.copilot ? { organization: need(raw.copilot.organization, 'copilot.organization'), token: need(raw.copilot.token, 'copilot.token') } : null,
  };
}

export function readConfig(path: string): TeamConfig {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new ConfigError(`Cannot read ${path}. Copy team.example.json to start`);
  }
  // It holds the Google secret and admin keys.
  check(process.platform === 'win32' || !(statSync(path).mode & 0o077), `Others can read ${path}. Run: chmod 600 ${path}`);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new ConfigError(`${path} is not valid JSON: ${(error as Error).message}`);
  }
  return parseConfig(raw, dirname(resolve(path)));
}
