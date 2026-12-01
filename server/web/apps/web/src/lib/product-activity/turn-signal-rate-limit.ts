// Per-process token buckets: each user refills 120 signals per minute, with a
// burst of 120. Budgets reset on restart and are independent per replica.
const REFILL_PER_MINUTE = 120;
const BURST = 120;
const MINUTE_MS = 60_000;
const MAX_TRACKED_USERS = 10_000;

interface Bucket {
  tokens: number;
  updatedAt: number;
}

export interface ProductActivityTurnRateLimitResult {
  readonly limited: boolean;
  readonly retryAfterSeconds: number;
}

const buckets = new Map<number, Bucket>();

export function consumeProductActivityTurnRateLimit(
  userId: number,
): ProductActivityTurnRateLimitResult {
  const now = Date.now();
  const existing = buckets.get(userId);
  const tokens = existing
    ? Math.min(
        BURST,
        existing.tokens +
          (Math.max(0, now - existing.updatedAt) * REFILL_PER_MINUTE) /
            MINUTE_MS,
      )
    : BURST;

  buckets.delete(userId);
  while (buckets.size >= MAX_TRACKED_USERS) {
    const oldest = buckets.keys().next().value;
    if (oldest === undefined) break;
    buckets.delete(oldest);
  }

  const limited = tokens < 1;
  buckets.set(userId, {
    tokens: limited ? tokens : tokens - 1,
    updatedAt: now,
  });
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
