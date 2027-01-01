#!/usr/bin/env node
// Connects Claude Code on this laptop to your company's usage dashboard.
//   node aiobs.mjs login https://ai.example.com
//   node aiobs.mjs status
//   node aiobs.mjs logout
// It changes Claude Code's settings and exits. Claude Code itself sends the usage.
import { spawn } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, join } from 'node:path';

const settingsPath = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json');
const ENDPOINT = 'OTEL_EXPORTER_OTLP_ENDPOINT';
const HEADERS = 'OTEL_EXPORTER_OTLP_HEADERS';
const settingsFor = (server, key) => ({
  CLAUDE_CODE_ENABLE_TELEMETRY: '1',
  OTEL_METRICS_EXPORTER: 'otlp',
  OTEL_LOGS_EXPORTER: 'otlp',
  OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
  OTEL_METRICS_INCLUDE_REPOSITORY: 'true',
  OTEL_METRICS_INCLUDE_ENTRYPOINT: 'true',
  [ENDPOINT]: server,
  [HEADERS]: `Authorization=Bearer ${key}`,
});

class Problem extends Error {}

function readSettings() {
  if (!existsSync(settingsPath)) return {};
  try {
    return JSON.parse(readFileSync(settingsPath, 'utf8'));
  } catch (error) {
    throw new Problem(`${settingsPath} is not valid JSON, so it was left alone: ${error.message}`);
  }
}

function writeSettings(settings) {
  // A linked settings file, as dotfile managers make, stays a link.
  const path = existsSync(settingsPath) ? realpathSync(settingsPath) : settingsPath;
  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path)) {
    const backups = join(dirname(settingsPath), 'backups');
    mkdirSync(backups, { recursive: true });
    const backup = join(backups, `settings.json.before-aiobs-${Date.now()}`);
    copyFileSync(path, backup);
    chmodSync(backup, 0o600);
  }
  // Written beside the original and swapped in, so a crash cannot leave half a file. It holds a key.
  writeFileSync(`${path}.aiobs`, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${path}.aiobs`, path);
}

async function post(server, path, body, headers = {}) {
  let response;
  try {
    response = await fetch(`${server}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    throw new Problem(`Could not reach ${server}: ${error.cause?.message ?? error.message}`);
  }
  const answer = await response.json().catch(() => ({}));
  if (!response.ok) throw new Problem(answer.error ?? `${server} answered ${response.status}`);
  return { status: response.status, ...answer };
}

const keyIn = (env) => env?.[HEADERS]?.match(/(?:^|,)Authorization=Bearer (aiobs_[\w-]+)/)?.[1] ?? null;

function openBrowser(url) {
  if (process.env.SSH_CONNECTION || (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY)) return;
  const [command, args] = process.platform === 'darwin' ? ['open', [url]]
    : process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : ['xdg-open', [url]];
  spawn(command, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}

async function login(address) {
  let url;
  try {
    url = new URL(address);
  } catch {
    throw new Problem('Give your company\'s address, such as: node aiobs.mjs login https://ai.example.com');
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) throw new Problem('The address must start with https://');
  const server = url.origin;

  const env = readSettings().env ?? {};
  // Someone else already receives this laptop's telemetry. Replacing that is their decision.
  const elsewhere = Object.keys(env).filter((name) => /^OTEL_EXPORTER_OTLP_(\w+_)?ENDPOINT$/.test(name) && env[name].replace(/\/$/, '') !== server);
  if (elsewhere.length) {
    throw new Problem(`Claude Code already sends telemetry to ${env[elsewhere[0]]}. Nothing was changed.\n` +
      `To switch, remove ${elsewhere.join(' and ')} from "env" in ${settingsPath} and run this again.`);
  }
  if (env[HEADERS] && !keyIn(env)) {
    throw new Problem(`${HEADERS} is already set to something else in ${settingsPath}. Nothing was changed.`);
  }

  const start = await post(server, '/api/connect/start', { machine: hostname() });
  console.log(`Open this page and sign in with your work Google account:\n\n  ${start.url}\n\nCheck that it shows this code: ${start.code}\n`);
  openBrowser(start.url);
  const until = Date.now() + start.expiresIn * 1000;
  let done;
  do {
    if (Date.now() > until) throw new Problem('Nobody approved this in time. Run it again.');
    await new Promise((resolve) => setTimeout(resolve, 2000));
    done = await post(server, '/api/connect/finish', { secret: start.secret });
  } while (done.status === 202);

  const old = keyIn(env);
  // Read again: Claude Code may have changed its settings while we waited.
  const settings = readSettings();
  writeSettings({ ...settings, env: { ...settings.env, ...settingsFor(server, done.key) } });
  if (old) await post(server, '/api/disconnect', {}, { authorization: `Bearer ${old}` }).catch(() => {});
  console.log(`Connected as ${done.email}. Claude Code sends usage numbers from its next session on, never your prompts.`);
}

async function logout() {
  const settings = readSettings();
  const key = keyIn(settings.env);
  if (!key) return console.log('This laptop is not connected.');
  const server = settings.env[ENDPOINT];
  const env = { ...settings.env };
  for (const name of Object.keys(settingsFor('', ''))) delete env[name];
  if (Object.keys(env).length) settings.env = env;
  else delete settings.env;
  writeSettings(settings);
  try {
    await post(server, '/api/disconnect', {}, { authorization: `Bearer ${key}` });
    console.log('Disconnected. The key is removed from this laptop and cancelled.');
  } catch (error) {
    throw new Problem(`The key is removed from this laptop, but could not be cancelled: ${error.message}\nCancel it on the dashboard under your laptops.`);
  }
}

function status() {
  const { env } = readSettings();
  console.log(keyIn(env) ? `Connected to ${env[ENDPOINT]}.` : 'This laptop is not connected.');
}

const [command, address] = process.argv.slice(2);
const commands = { login: () => login(address), logout, status };
if (!Object.hasOwn(commands, command ?? '')) {
  console.error('Usage: node aiobs.mjs <login ADDRESS | status | logout>');
  process.exit(1);
}
try {
  await commands[command]();
} catch (error) {
  if (!(error instanceof Problem)) throw error;
  console.error(error.message);
  process.exit(1);
}
