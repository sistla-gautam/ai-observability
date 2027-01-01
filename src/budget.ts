import { spawn } from 'node:child_process';
import { basename } from 'node:path';
import { costOf } from './pricing.ts';
import type { Budget, Store, StoredRequest } from './store.ts';

/** Percent of a budget that sets off a notification. */
const LEVELS = [100, 80];

export interface BudgetStatus extends Budget {
  name: string;
  month: string;
  usedUsd: number;
  /** Where the month ends at the pace so far. */
  projectedUsd: number;
}

export function budgetStatus(
  budgets: Budget[], requests: StoredRequest[], timeZone: string, now = new Date(),
): BudgetStatus[] {
  if (!budgets.length) return [];
  const format = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
  });
  const partsOf = (date: Date) => Object.fromEntries(format.formatToParts(date).map((p) => [p.type, p.value]));
  const today = partsOf(now);
  const month = `${today.year}-${today.month}`;
  const days = new Date(Date.UTC(Number(today.year), Number(today.month), 0)).getUTCDate();
  // At least a day, so the first hours of a month do not predict a fortune.
  const elapsed = Math.max(1, Number(today.day) - 1 + Number(today.hour) / 24);
  const spent = new Map<string, number>();
  for (const r of requests) {
    const at = partsOf(new Date(r.timestamp));
    if (`${at.year}-${at.month}` !== month) continue;
    const cost = costOf(r)?.total ?? 0;
    for (const key of ['', r.project]) spent.set(key, (spent.get(key) ?? 0) + cost);
  }
  return budgets.map((budget) => {
    const usedUsd = spent.get(budget.project) ?? 0;
    return {
      ...budget, month, usedUsd,
      name: budget.project ? basename(budget.project) || budget.project : 'All projects',
      projectedUsd: Math.max(usedUsd, (usedUsd / elapsed) * days),
    };
  });
}

export type Notify = (title: string, body: string) => Promise<void>;

/** Shows a desktop notification on Linux. */
export const notifyDesktop: Notify = (title, body) => new Promise((resolve, reject) => {
  // Project names go after `--` so none can be read as an option.
  const child = spawn('notify-send', ['--app-name=AI observability', '--', title, body], { stdio: 'ignore', timeout: 10_000 });
  child.on('error', reject);
  child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`notify-send stopped with ${code}`))));
});

const usd = (value: number) => `$${value.toFixed(2)}`;

/** Notifies once a month for each level a budget has passed. */
export async function alertBudgets(
  store: Store, timeZone: string, notify: Notify = notifyDesktop, now = new Date(),
): Promise<void> {
  const budgets = store.budgets();
  if (!budgets.length) return;
  for (const { project, name, month, usedUsd, monthlyUsd } of budgetStatus(budgets, store.requests(), timeZone, now)) {
    const passed = LEVELS.filter((level) => usedUsd >= (monthlyUsd * level) / 100);
    // Going straight past both levels says so once, not twice.
    const [highest, ...lower] = passed;
    if (highest === undefined || !store.claimAlert(project, month, highest)) continue;
    try {
      await notify(
        highest === 100 ? `AI budget reached: ${name}` : `AI budget at ${highest}%: ${name}`,
        `${usd(usedUsd)} of ${usd(monthlyUsd)} used this month, at API prices.`);
      for (const level of lower) store.claimAlert(project, month, level);
    } catch (error) {
      store.releaseAlert(project, month, highest);
      console.error(`Could not show a budget notification: ${(error as Error).message}`);
    }
  }
}
