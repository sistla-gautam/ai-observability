import { readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const cache = new Map<string, string>();

/**
 * The project a working directory belongs to: its git repository root, so that
 * work in `repo/apps/web` counts towards `repo`. A linked worktree counts
 * towards its main repository. Falls back to the directory itself.
 */
export function projectOf(cwd: string): string {
  let project = cache.get(cwd);
  if (project === undefined) {
    project = findRoot(cwd) ?? cwd;
    cache.set(cwd, project);
  }
  return project;
}

function findRoot(cwd: string): string | null {
  for (let dir = cwd; ; dir = dirname(dir)) {
    const git = join(dir, '.git');
    const stat = statSync(git, { throwIfNoEntry: false });
    if (stat?.isDirectory()) return dir;
    if (stat?.isFile()) {
      const target = readFileSync(git, 'utf8').match(/^gitdir: (.+)$/m)?.[1];
      const main = target && resolve(dir, target).match(/^(.+)\/\.git\/worktrees\/[^/]+$/)?.[1];
      return main || dir;
    }
    if (dir === dirname(dir)) return null;
  }
}
