// Per-process, per-user terminal mint buckets; budgets reset on restart and
// are independent per replica. A healthy page mints once per chat and a failed
// connect cycle re-mints once. Ten per minute caps runaway paid wake loops.
const REFILL_PER_MINUTE = 10;
const BURST = 10;
const MINUTE_MS = 60_000;
const MAX_TRACKED_SCOPES = 10_000;

interface Bucket {
  tokens: number;
  updatedAt: number;
}

export interface TerminalMintRateLimitResult {
  limited: boolean;
  retryAfterSeconds: number;
}

const buckets = new Map<string, Bucket>();

export function consumeTerminalMintRateLimit(
  userId: number,
  now = Date.now(),
): TerminalMintRateLimitResult {
  const key = String(userId);
  const existing = buckets.get(key);
  const tokens = existing
    ? Math.min(
        BURST,
        existing.tokens +
          (Math.max(0, now - existing.updatedAt) * REFILL_PER_MINUTE) /
            MINUTE_MS,
      )
    : BURST;
  // Bound memory using the same oldest-scope eviction as sibling limiters.
  buckets.delete(key);
  while (buckets.size >= MAX_TRACKED_SCOPES) {
    const oldest = buckets.keys().next().value;
    if (oldest === undefined) break;
    buckets.delete(oldest);
  }
  const limited = tokens < 1;
  buckets.set(key, { tokens: limited ? tokens : tokens - 1, updatedAt: now });
  return {
    limited,
    retryAfterSeconds: limited
      ? Math.max(
          1,
          Math.ceil(((1 - tokens) * MINUTE_MS) / REFILL_PER_MINUTE / 1000),
        )
      : 0,
  };
}
