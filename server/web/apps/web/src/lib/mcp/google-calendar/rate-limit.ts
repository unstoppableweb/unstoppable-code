import { resolveTrustedClientIp } from '@/lib/client-ip';

const MAX_REQUESTS_PER_WINDOW = 120;
const WINDOW_MS = 60 * 1000;

interface RateLimitBucket {
  count: number;
  windowStartedAt: number;
}

const buckets = new Map<string, RateLimitBucket>();

let lastSweepAt = 0;

export interface McpRateLimitResult {
  limited: boolean;
  retryAfterSeconds: number;
}

function sweepExpiredBuckets(now: number): void {
  if (now - lastSweepAt < WINDOW_MS) return;
  lastSweepAt = now;
  for (const [key, bucket] of buckets) {
    if (now - bucket.windowStartedAt >= WINDOW_MS) {
      buckets.delete(key);
    }
  }
}

export function consumeGoogleCalendarMcpRateLimit(
  request: Request,
): McpRateLimitResult {
  return consumeMcpRateLimit(
    `ip:${resolveTrustedClientIp(request) ?? 'unknown'}`,
  );
}

export function consumeMcpRateLimit(
  key: string,
  maxRequests = MAX_REQUESTS_PER_WINDOW,
): McpRateLimitResult {
  const now = Date.now();
  sweepExpiredBuckets(now);
  const existing = buckets.get(key);

  if (!existing || now - existing.windowStartedAt >= WINDOW_MS) {
    buckets.set(key, { count: 1, windowStartedAt: now });
    return { limited: false, retryAfterSeconds: 0 };
  }

  if (existing.count >= maxRequests) {
    return {
      limited: true,
      retryAfterSeconds: Math.max(
        1,
        Math.ceil((existing.windowStartedAt + WINDOW_MS - now) / 1000),
      ),
    };
  }

  existing.count += 1;
  return { limited: false, retryAfterSeconds: 0 };
}
