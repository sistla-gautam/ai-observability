import { fileURLToPath } from 'node:url';
import { alertBudgets } from './budget.ts';
import { labelPrompts } from './labels.ts';
import { createApp, isLoopback } from './server.ts';
import { claudeCode } from './sources/claude-code.ts';
import { Store } from './store.ts';

const SYNC_EVERY_MS = 60_000;
/** Wait before trying again when labelling failed, so a lasting problem is not retried every minute. */
const LABEL_RETRY_MS = 60 * 60_000;
const sources = [claudeCode()];

const command = process.argv[2];
const labelChoice = command === 'labels' && ['on', 'off'].includes(process.argv[3] ?? '') ? process.argv[3] : null;
if (command !== 'serve' && command !== 'ingest' && !labelChoice) {
  console.error('Usage: node src/main.ts <serve | ingest | labels on | labels off>');
  process.exit(1);
}

const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 4317);
const password = process.env.DASHBOARD_PASSWORD || undefined;
if (command === 'serve' && !password && !isLoopback(host)) {
  console.error(`Refusing to listen on ${host} without DASHBOARD_PASSWORD: anyone could read your usage.`);
  process.exit(1);
}

const store = new Store(process.env.DB_PATH || fileURLToPath(new URL('../data/usage.db', import.meta.url)));

if (labelChoice) {
  store.set('label_prompts', Number(labelChoice === 'on'));
  store.close();
  console.log(labelChoice === 'on'
    ? 'Labelling is on. While the dashboard runs, the text of new prompts goes to Claude Haiku to be labelled. Only the label is saved.'
    : 'Labelling is off. Existing labels are kept.');
  process.exit(0);
}

let nextLabelling = 0;

/** Runs beside the import, so a slow answer never holds it up. */
async function label(): Promise<void> {
  if (Date.now() < nextLabelling || !store.setting('label_prompts')) return;
  nextLabelling = Infinity;
  let wait = 0;
  for (const source of sources) {
    try {
      const labelled = await labelPrompts(store, source);
      if (labelled) console.log(`${source.id}: labelled ${labelled} prompts`);
      // Whatever is left could not be labelled this time.
      if (store.unlabelled(source.id).size) wait = LABEL_RETRY_MS;
    } catch (error) {
      console.error((error as Error).message);
      wait = LABEL_RETRY_MS;
    }
  }
  nextLabelling = Date.now() + wait;
}

async function sync(): Promise<void> {
  for (const source of sources) {
    const { files, changedFiles, skippedLines } = await store.sync(source);
    if (changedFiles) {
      console.log(`${source.id}: read ${changedFiles} of ${files} files` +
        (skippedLines ? `, skipped ${skippedLines} unreadable lines` : ''));
    }
  }
  await alertBudgets(store, Intl.DateTimeFormat().resolvedOptions().timeZone);
}

await sync();
if (command === 'ingest') {
  store.close();
} else {
  createApp(store, password).listen(port, host, () => {
    console.log(`Dashboard: http://${host.includes(':') ? `[${host}]` : host}:${port}`);
  });
  void label();
  const again = () => setTimeout(() => sync().then(() => void label()).catch(console.error).finally(again), SYNC_EVERY_MS);
  again();
}
