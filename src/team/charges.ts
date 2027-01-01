import type { TeamConfig } from './config.ts';
import type { Charge, CopilotDay, TeamStore } from './store.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** How far back the first fetch goes. */
const FIRST_FETCH = 30 * DAY;
/** Later fetches look back this far again, because providers finish their numbers late. */
const OVERLAP = 3 * DAY;

export interface Addresses {
  cursor: string;
  github: string;
}

export const ADDRESSES: Addresses = { cursor: 'https://api.cursor.com', github: 'https://api.github.com' };

async function getJson(url: string, options: RequestInit): Promise<any> {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(60_000) });
  // The answer may quote the key, so only the status is reported.
  if (!response.ok) throw new Error(`${new URL(url).pathname} answered ${response.status}`);
  return response.status === 204 ? null : response.json();
}

/** Reads what Cursor charged for each event. */
export async function fetchCursor(apiKey: string, from: number, to: number, base = ADDRESSES.cursor): Promise<Charge[]> {
  const charges: Charge[] = [];
  for (let page = 1; ; page++) {
    const body = await getJson(`${base}/teams/filtered-usage-events`, {
      method: 'POST',
      headers: { authorization: `Basic ${Buffer.from(`${apiKey}:`).toString('base64')}`, 'content-type': 'application/json' },
      // Cursor includes both ends.
      body: JSON.stringify({ startDate: from, endDate: to - 1, page, pageSize: 1000 }),
    });
    for (const event of body.usageEvents ?? []) {
      const usage = event.tokenUsage ?? {};
      const charged = Number(event.chargedCents ?? 0) / 100;
      charges.push({
        who: String(event.userEmail || event.serviceAccountName || 'unknown').toLowerCase(),
        at: Number(event.timestamp), model: String(event.model ?? 'unknown'),
        tokens: ['inputTokens', 'outputTokens', 'cacheWriteTokens', 'cacheReadTokens'].reduce((n, k) => n + Number(usage[k] ?? 0), 0),
        usedUsd: usage.totalCents === undefined ? charged : Number(usage.totalCents) / 100, chargedUsd: charged,
      });
    }
    if (!body.pagination?.hasNextPage) return charges;
  }
}

const github = (token: string) => ({
  headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'aiobs' },
});

async function copilotUsers(organization: string, token: string, base: string): Promise<string[]> {
  const users: string[] = [];
  for (let page = 1; ; page++) {
    const body = await getJson(`${base}/orgs/${encodeURIComponent(organization)}/copilot/billing/seats?per_page=100&page=${page}`, github(token));
    const seats = body?.seats ?? [];
    for (const seat of seats) if (seat.assignee?.login) users.push(seat.assignee.login);
    if (seats.length < 100) return users;
  }
}

/** Reads one UTC day of Copilot cost, person by person: GitHub only splits it when asked for one. */
export async function fetchCopilotDay(
  organization: string, token: string, users: string[], day: number, base = ADDRESSES.github,
): Promise<Charge[]> {
  const date = new Date(day);
  const charges: Charge[] = [];
  for (const user of users) {
    const query = new URLSearchParams({
      year: String(date.getUTCFullYear()), month: String(date.getUTCMonth() + 1), day: String(date.getUTCDate()), user,
    });
    const body = await getJson(`${base}/organizations/${encodeURIComponent(organization)}/settings/billing/ai_credit/usage?${query}`, github(token));
    for (const item of body?.usageItems ?? []) {
      if (!/copilot/i.test(item.product)) continue;
      charges.push({
        who: user.toLowerCase(), at: day, model: String(item.model || item.sku),
        tokens: ['tokenInput', 'tokenOutput', 'tokenCacheRead', 'tokenCacheWrite'].reduce((n, k) => n + Number(item[k] ?? 0), 0),
        usedUsd: Number(item.grossAmount ?? 0), chargedUsd: Number(item.netAmount ?? 0),
      });
    }
  }
  return charges;
}

export async function fetchCopilotActivity(
  organization: string, token: string, day: string, base = ADDRESSES.github,
): Promise<CopilotDay[]> {
  const body = await getJson(`${base}/orgs/${encodeURIComponent(organization)}/copilot/metrics/reports/users-1-day?day=${day}`, github(token));
  const rows: CopilotDay[] = [];
  for (const link of body?.download_links ?? []) {
    // The link is signed, so our token stays out of it.
    const response = await fetch(link, { signal: AbortSignal.timeout(60_000) });
    if (!response.ok) throw new Error(`The Copilot report download answered ${response.status}`);
    const text = (await response.text()).trim();
    const items = text.startsWith('[') ? JSON.parse(text) : text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
    for (const item of items) {
      if (!item.user_login) continue;
      rows.push({
        who: String(item.user_login).toLowerCase(), day: item.day ?? day,
        prompts: Number(item.user_initiated_interaction_count ?? 0), suggestions: Number(item.code_generation_activity_count ?? 0),
        accepted: Number(item.code_acceptance_activity_count ?? 0),
        linesAdded: Number(item.loc_added_sum ?? 0), linesRemoved: Number(item.loc_deleted_sum ?? 0),
      });
    }
  }
  return rows;
}

/** Fetches whatever is due: Cursor hourly, as it asks, and Copilot daily. */
export async function fetchCharges(
  store: TeamStore, config: TeamConfig, addresses = ADDRESSES, now = Date.now(),
): Promise<void> {
  const due = (source: string, every: number) => now - Number(store.note(`${source}_tried`) ?? 0) >= every;
  const start = (source: string) => {
    const last = Number(store.note(`${source}_fetched`) ?? 0);
    return last ? last - OVERLAP : now - FIRST_FETCH;
  };
  const attempt = async (source: string, every: number, work: () => Promise<void>) => {
    if (!due(source, every)) return;
    store.setNote(`${source}_tried`, String(now));
    try {
      await work();
      store.setNote(`${source}_fetched`, String(now));
      store.setNote(`${source}_error`, '');
    } catch (error) {
      store.setNote(`${source}_error`, (error as Error).message);
      console.error(`Could not fetch ${source} usage: ${(error as Error).message}`);
    }
  };

  const { cursor, copilot } = config;
  if (cursor) {
    await attempt('cursor', HOUR, async () => {
      const from = start('cursor');
      store.replaceCharges('cursor', from, now, await fetchCursor(cursor.apiKey, from, now, addresses.cursor));
    });
  }
  if (copilot) {
    await attempt('copilot', DAY, async () => {
      const users = await copilotUsers(copilot.organization, copilot.token, addresses.github);
      for (let day = Math.floor(start('copilot') / DAY) * DAY; day < now; day += DAY) {
        store.replaceCharges('copilot', day, day + DAY,
          await fetchCopilotDay(copilot.organization, copilot.token, users, day, addresses.github));
      }
    });
    await attempt('copilot_activity', DAY, async () => {
      // Today's report does not exist yet.
      for (let day = Math.floor(start('copilot_activity') / DAY) * DAY; day < now - DAY; day += DAY) {
        store.saveCopilotDays(await fetchCopilotActivity(
          copilot.organization, copilot.token, new Date(day).toISOString().slice(0, 10), addresses.github));
      }
    });
  }
}
