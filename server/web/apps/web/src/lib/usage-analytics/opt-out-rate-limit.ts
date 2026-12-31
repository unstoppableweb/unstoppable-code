import { normalizeIpLiteral, resolveTrustedClientIp } from '@/lib/client-ip';
import { loggerFor } from '@/lib/logger';

const OPT_OUT_PING_RATE_LIMIT_MAX = 20;
const OPT_OUT_PING_RATE_LIMIT_WINDOW_MS = 60 * 1000;
const OPT_OUT_PING_MAX_BUCKETS = 50_000;
const UNRESOLVED_CLIENT_KEY = 'unresolved';

const log = loggerFor('usage-analytics-opt-out');

interface Bucket {
  count: number;
  windowStartedAt: number;
}

const buckets = new Map<string, Bucket>();
let lastSweepAt = 0;

type Refusal = 'unresolved_bucket_full' | 'bucket_cap_reached';
const lastWarnedAt: Record<Refusal, number> = {
  unresolved_bucket_full: Number.NEGATIVE_INFINITY,
  bucket_cap_reached: Number.NEGATIVE_INFINITY,
};

function warnRefusal(refusal: Refusal, now: number): void {
  if (now - lastWarnedAt[refusal] < OPT_OUT_PING_RATE_LIMIT_WINDOW_MS) return;
  lastWarnedAt[refusal] = now;
  log.warn('Usage analytics opt-out pings dropped by the rate limiter', {
    refusal,
  });
}

function bucketKeyFor(ip: string | null): string {
  if (ip === null) return UNRESOLVED_CLIENT_KEY;
  const normalized = normalizeIpLiteral(ip);
  if (normalized === null) return UNRESOLVED_CLIENT_KEY;
  if (!normalized.includes(':')) return normalized;
  return `${normalized.split(':').slice(0, 4).join(':')}::/64`;
}

function isExpired(bucket: Bucket, now: number): boolean {
  return now - bucket.windowStartedAt >= OPT_OUT_PING_RATE_LIMIT_WINDOW_MS;
}

function reclaimOldestExpiredBuckets(now: number): void {
  for (const [key, bucket] of buckets) {
    if (!isExpired(bucket, now)) return;
    buckets.delete(key);
  }
}

function sweepExpiredBuckets(now: number): void {
  if (now - lastSweepAt < OPT_OUT_PING_RATE_LIMIT_WINDOW_MS) return;
  lastSweepAt = now;
  for (const [key, bucket] of buckets) {
    if (isExpired(bucket, now)) buckets.delete(key);
  }
}

export function consumeOptOutPingRateLimit(request: Request): boolean {
  const now = Date.now();
  sweepExpiredBuckets(now);
  const ip = resolveTrustedClientIp(request);
  const key = bucketKeyFor(ip);
  const existing = buckets.get(key);
  if (!existing || isExpired(existing, now)) {
    if (!existing && buckets.size >= OPT_OUT_PING_MAX_BUCKETS) {
      reclaimOldestExpiredBuckets(now);
      if (buckets.size >= OPT_OUT_PING_MAX_BUCKETS) {
        warnRefusal('bucket_cap_reached', now);
        return true;
      }
    }
    buckets.delete(key);
    buckets.set(key, { count: 1, windowStartedAt: now });
    return false;
  }
  if (existing.count >= OPT_OUT_PING_RATE_LIMIT_MAX) {
    if (key === UNRESOLVED_CLIENT_KEY)
      warnRefusal('unresolved_bucket_full', now);
    return true;
  }
  existing.count += 1;
  return false;
}

export function resetOptOutPingRateLimitForTests(): void {
  buckets.clear();
  lastSweepAt = 0;
  lastWarnedAt.unresolved_bucket_full = Number.NEGATIVE_INFINITY;
  lastWarnedAt.bucket_cap_reached = Number.NEGATIVE_INFINITY;
}
