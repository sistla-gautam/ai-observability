import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fetchCharges } from './charges.ts';
import { checkAccounts } from './checks.ts';
import { ConfigError, readConfig, type TeamConfig } from './config.ts';
import { Google } from './google.ts';
import { createTeamApp } from './server.ts';
import { TeamStore } from './store.ts';

// Files made here, such as the database and backups, are for this account only.
process.umask(0o077);

const CHORES_EVERY_MS = 10 * 60_000;

const [command, file] = process.argv.slice(2);
if (command !== 'serve' && !(command === 'backup' && file)) {
  console.error('Usage: node src/team/main.ts <serve | backup FILE>');
  process.exit(1);
}

let config: TeamConfig;
try {
  config = readConfig(process.env.TEAM_CONFIG || 'team.json');
} catch (error) {
  if (!(error instanceof ConfigError)) throw error;
  console.error(error.message);
  process.exit(1);
}

const store = new TeamStore(config);
if (command === 'backup') {
  const path = resolve(file!);
  if (existsSync(path)) {
    console.error(`${path} already exists`);
    process.exit(1);
  }
  store.backup(path);
  store.close();
  console.log(`Backup written to ${path}. It holds personal data, so store it like the database.`);
} else {
  const google = new Google(config);
  const server = createTeamApp(store, config, google);
  server.listen(config.listen.port, config.listen.host, () => console.log(`Team dashboard: ${config.publicUrl}`));

  const chores = async () => {
    store.forgetOld();
    await checkAccounts(store, google);
    await fetchCharges(store, config);
  };
  const again = () => chores().catch(console.error).finally(() => setTimeout(again, CHORES_EVERY_MS).unref());
  void again();

  const stop = () => server.close(() => {
    store.close();
    process.exit(0);
  }).closeIdleConnections();
  process.on('SIGTERM', stop).on('SIGINT', stop);
}
