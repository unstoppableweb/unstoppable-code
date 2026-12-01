const WINDOW_MS = 60_000;
const MAX_REQUESTS_PER_WINDOW = 30;

interface Bucket {
  count: number;
  resetAt: number;
}

const buckets = new Map<number, Bucket>();
let nextCleanupAt = 0;

function cleanupExpiredBuckets(now: number): void {
  if (now < nextCleanupAt) return;
  for (const [userId, bucket] of buckets) {
    if (bucket.resetAt <= now) buckets.delete(userId);
  }
  nextCleanupAt = now + WINDOW_MS;
}

export function consumeModelRoutingRateLimit(
  userId: number,
  now = Date.now(),
): { limited: boolean; retryAfterSeconds: number } {
  cleanupExpiredBuckets(now);
  const existing = buckets.get(userId);
  const bucket =
    existing && existing.resetAt > now
      ? existing
      : { count: 0, resetAt: now + WINDOW_MS };
  bucket.count += 1;
  buckets.set(userId, bucket);
  return {
    limited: bucket.count > MAX_REQUESTS_PER_WINDOW,
    retryAfterSeconds: Math.max(1, Math.ceil((bucket.resetAt - now) / 1_000)),
  };
}
