import type { StoredRequest } from './store.ts';

/** Cache write tokens that stored again what the previous request had already sent. */
export interface Rewritten {
  /** The cache had expired. */
  afterPause: number;
  /** Something early in the prompt changed, such as the model or the tools. */
  otherReason: number;
}

const FIVE_MINUTES = 5 * 60_000;
const HOUR = 60 * 60_000;

/**
 * Compares each request with the one before it in the same conversation. What
 * the earlier prompt held but this one could not read from cache was written
 * again. `compactions` holds times (ms) by session: a summary is new content.
 */
export function rewrites(
  requests: StoredRequest[], compactions: Map<string, number[]>,
): Map<StoredRequest, Rewritten> {
  const result = new Map<StoredRequest, Rewritten>();
  // Telemetry does not say whether a subagent made a request, so those are left out.
  const threads = Map.groupBy(requests.filter((r) => !r.background), (r) => `${r.source}/${r.sessionId}/${r.agentId ?? ''}`);
  for (const thread of threads.values()) {
    const compacted = compactions.get(`${thread[0]!.source}/${thread[0]!.sessionId}`) ?? [];
    for (let i = 1; i < thread.length; i++) {
      const before = thread[i - 1]!, r = thread[i]!;
      const from = Date.parse(before.timestamp), to = Date.parse(r.timestamp);
      const lost = before.input + before.cacheWrite5m + before.cacheWrite1h + before.cacheRead - r.cacheRead;
      const again = Math.min(lost, r.cacheWrite5m + r.cacheWrite1h);
      if (again <= 0 || (!r.agentId && compacted.some((t) => t >= from && t <= to))) continue;
      // The cache lasts an hour or five minutes, counted from its last use.
      const paused = to - from > (r.cacheWrite1h ? HOUR : FIVE_MINUTES);
      result.set(r, { afterPause: paused ? again : 0, otherReason: paused ? 0 : again });
    }
  }
  return result;
}
