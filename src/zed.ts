import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const defaultPath = () =>
  join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'zed', 'db', '0-stable', 'db.sqlite');

/**
 * Ids of the Claude sessions started in Zed. The table is private to Zed and may
 * change, so any trouble reading it means "none known" and never stops an import.
 */
export function zedSessions(path = defaultPath()): Set<string> {
  if (!existsSync(path)) return new Set();
  try {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const rows = db
        .prepare("SELECT session_id AS id FROM sidebar_threads WHERE agent_id = 'claude-acp' AND session_id IS NOT NULL")
        .all();
      return new Set(rows.map((r) => String(r.id)));
    } finally {
      db.close();
    }
  } catch (error) {
    console.error(`Could not read Zed's thread list: ${(error as Error).message}`);
    return new Set();
  }
}
