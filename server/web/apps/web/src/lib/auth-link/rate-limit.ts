import { resolveTrustedClientIp } from '@/lib/client-ip';

const AUTH_LINK_RATE_LIMIT_MAX = 60;
const AUTH_LINK_RATE_LIMIT_WINDOW_MS = 60 * 1000;

interface RateLimitBucket {
  count: number;
  windowStartedAt: number;
}

const buckets = new Map<string, RateLimitBucket>();

let lastSweepAt = 0;

export interface AuthLinkRateLimitResult {
  limited: boolean;
  retryAfterSeconds: number;
}

export type AuthLinkEndpoint = 'mint' | 'consume';

function sweepExpiredBuckets(now: number): void {
  if (now - lastSweepAt < AUTH_LINK_RATE_LIMIT_WINDOW_MS) {
    return;
  }
  lastSweepAt = now;
  for (const [key, bucket] of buckets) {
    if (now - bucket.windowStartedAt >= AUTH_LINK_RATE_LIMIT_WINDOW_MS) {
      buckets.delete(key);
    }
  }
}

export function consumeAuthLinkRateLimit(
  request: Request,
  endpoint: AuthLinkEndpoint,
): AuthLinkRateLimitResult {
  const now = Date.now();
  sweepExpiredBuckets(now);
  const key = `${endpoint}:ip:${resolveTrustedClientIp(request) ?? 'unknown'}`;
  const existing = buckets.get(key);

  if (
    !existing ||
    now - existing.windowStartedAt >= AUTH_LINK_RATE_LIMIT_WINDOW_MS
  ) {
    buckets.set(key, { count: 1, windowStartedAt: now });
    return { limited: false, retryAfterSeconds: 0 };
  }

  if (existing.count >= AUTH_LINK_RATE_LIMIT_MAX) {
    return {
      limited: true,
      retryAfterSeconds: Math.max(
        1,
        Math.ceil(
          (existing.windowStartedAt + AUTH_LINK_RATE_LIMIT_WINDOW_MS - now) /
            1000,
        ),
      ),
    };
  }

  existing.count += 1;
  return { limited: false, retryAfterSeconds: 0 };
}
