import type { Google } from './google.ts';
import type { TeamStore } from './store.ts';

const CHECK_EVERY_MS = 20 * 3_600_000;

/**
 * Asks Google whether each person's account still works, at least daily. Only a
 * clear refusal ends access: Google being unreachable must not lock everyone out.
 */
export async function checkAccounts(store: TeamStore, google: Google, now = Date.now()): Promise<void> {
  for (const { id, refreshToken } of store.dueForCheck(now - CHECK_EVERY_MS)) {
    const answer = refreshToken ? await google.stillAllowed(refreshToken) : 'no';
    if (answer === 'unknown') continue;
    if (answer === 'no') {
      store.signOutEverywhere(id);
      console.log('Google no longer accepts an account. Its keys are cancelled and it is signed out.');
    }
    store.checked(id, now);
  }
}
