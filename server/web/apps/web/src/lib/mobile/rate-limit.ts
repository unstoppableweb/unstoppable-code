import { resolveTrustedClientIp } from '@/lib/client-ip';

// In-memory per-IP rate limiter for the custom mobile OAuth endpoints. Better
// Auth's own rate limiter only covers its `/api/auth/*` handler, not these
// custom routes, so the token-exchange endpoint gets its own coarse backstop.
//
// The primary defense against exchange-code brute force is the 256-bit code,
// not this limiter, so the cap is deliberately generous: mobile clients
// frequently share a carrier-grade NAT egress IP, and a strict per-IP limit
// would throttle unrelated legitimate users. This only stops a single client
// hammering the endpoint. In-memory means per-instance and reset on restart,
// matching the existing 2FA-session limiter; a shared store (e.g. Redis) would
// be required for strict cross-instance enforcement.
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
