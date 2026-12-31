import { resolveTrustedClientIp } from '@/lib/client-ip';

const MOBILE_OAUTH_RATE_LIMIT_MAX = 60;
const MOBILE_OAUTH_RATE_LIMIT_WINDOW_MS = 60 * 1000;

interface RateLimitBucket {
  count: number;
  windowStartedAt: number;
}

const buckets = new Map<string, RateLimitBucket>();

export interface MobileOAuthRateLimitResult {
  limited: boolean;
  retryAfterSeconds: number;
}

function clientKey(request: Request): string {
  return `ip:${resolveTrustedClientIp(request) ?? 'unknown'}`;
}

export function consumeMobileOAuthRateLimit(
  request: Request,
): MobileOAuthRateLimitResult {
  const now = Date.now();
  const key = clientKey(request);
  const existing = buckets.get(key);

  if (
    !existing ||
    now - existing.windowStartedAt >= MOBILE_OAUTH_RATE_LIMIT_WINDOW_MS
  ) {
    buckets.set(key, { count: 1, windowStartedAt: now });
    return { limited: false, retryAfterSeconds: 0 };
  }

  if (existing.count >= MOBILE_OAUTH_RATE_LIMIT_MAX) {
    return {
      limited: true,
      retryAfterSeconds: Math.max(
        1,
        Math.ceil(
          (existing.windowStartedAt + MOBILE_OAUTH_RATE_LIMIT_WINDOW_MS - now) /
            1000,
        ),
      ),
    };
  }

  existing.count += 1;
  return { limited: false, retryAfterSeconds: 0 };
}
