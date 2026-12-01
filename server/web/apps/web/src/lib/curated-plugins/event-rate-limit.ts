import { resolveTrustedClientIp } from '@/lib/client-ip';

// Coarse per-instance ingestion backstop for curated-plugin telemetry. The
// durable idempotency key prevents duplicate counting, but without a request
// cap a caller can continuously generate new UUIDs and create unbounded rows.
//
// Each request consumes two buckets:
//   1. Per API key, so one desktop cannot flood ingestion.
//   2. Per source IP, so rotating disposable guest API keys cannot bypass the
//      per-key limit.
//
// The IP allowance is intentionally much larger because legitimate desktops
// can share NAT egress. This limiter is per process and resets on restart; a
// shared store would be required for strict cross-instance enforcement.
const EVENT_RATE_LIMIT_PER_API_KEY = 30;
const EVENT_RATE_LIMIT_PER_IP = 300;
const EVENT_RATE_LIMIT_WINDOW_MS = 60 * 1000;

interface RateLimitBucket {
  count: number;
  windowStartedAt: number;
}

const buckets = new Map<string, RateLimitBucket>();
let lastSweepAt = 0;

export interface CuratedPluginEventRateLimitResult {
  limited: boolean;
  retryAfterSeconds: number;
}

function sweepExpiredBuckets(now: number): void {
  if (now - lastSweepAt < EVENT_RATE_LIMIT_WINDOW_MS) return;

  lastSweepAt = now;
  for (const [key, bucket] of buckets) {
    if (now - bucket.windowStartedAt >= EVENT_RATE_LIMIT_WINDOW_MS) {
      buckets.delete(key);
    }
  }
}

function consumeBucket(
  key: string,
  max: number,
  now: number,
): CuratedPluginEventRateLimitResult {
  const existing = buckets.get(key);
  if (
    !existing ||
    now - existing.windowStartedAt >= EVENT_RATE_LIMIT_WINDOW_MS
  ) {
    buckets.set(key, { count: 1, windowStartedAt: now });
    return { limited: false, retryAfterSeconds: 0 };
  }

  if (existing.count >= max) {
    return {
      limited: true,
      retryAfterSeconds: Math.max(
        1,
        Math.ceil(
          (existing.windowStartedAt + EVENT_RATE_LIMIT_WINDOW_MS - now) / 1000,
        ),
      ),
    };
  }

  existing.count += 1;
  return { limited: false, retryAfterSeconds: 0 };
}

export function consumeCuratedPluginEventRateLimit(
  request: Request,
  apiKeyId: number,
): CuratedPluginEventRateLimitResult {
  const now = Date.now();
  sweepExpiredBuckets(now);

  const apiKeyResult = consumeBucket(
    `api-key:${apiKeyId}`,
    EVENT_RATE_LIMIT_PER_API_KEY,
    now,
  );
  if (apiKeyResult.limited) return apiKeyResult;

  return consumeBucket(
    `ip:${resolveTrustedClientIp(request) ?? 'unknown'}`,
    EVENT_RATE_LIMIT_PER_IP,
    now,
  );
}
