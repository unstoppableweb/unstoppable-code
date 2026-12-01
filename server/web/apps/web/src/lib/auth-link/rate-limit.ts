import { resolveTrustedClientIp } from '@/lib/client-ip';

// In-memory rate limiter for the auth-link mint and consume endpoints. Better
// Auth's own limiter only covers its `/api/auth/*` handler, not these custom
// routes, so they get their own coarse per-IP backstop.
//
// Deliberately client-neutral (`auth-link`, not `desktop-*`/`mobile-*`): the
// endpoint is shared by desktop and mobile, so it must not reuse either
// client-named limiter. The mint is bearer-authenticated (a valid credential is
// required before a code is created) and the consume is single-use, so a coarse
// per-IP cap is sufficient — this exists to bound abuse/DoS, not to gate auth.
//
// The mint (`POST`, bearer-authenticated) and consume (`GET`, unauthenticated
// single-use code) endpoints keep SEPARATE per-IP buckets (`AuthLinkEndpoint`),
// so a burst of invalid `consume` attempts from one IP/NAT (e.g. a scanner)
// cannot starve a legitimate caller's `mint` calls behind the same address.
//
// In-memory means per-instance and reset on restart; strict cross-instance
// enforcement would need a shared store (e.g. Redis).
const AUTH_LINK_RATE_LIMIT_MAX = 60;
const AUTH_LINK_RATE_LIMIT_WINDOW_MS = 60 * 1000;

interface RateLimitBucket {
  count: number;
  windowStartedAt: number;
}

const buckets = new Map<string, RateLimitBucket>();

// Timestamp of the last full eviction sweep. Bounds map growth on long-lived
// instances; swept at most once per window so per-request cost stays amortized.
let lastSweepAt = 0;

export interface AuthLinkRateLimitResult {
  limited: boolean;
  retryAfterSeconds: number;
}

/** Which auth-link endpoint a rate-limit check belongs to. Keeps the mint and
 * consume buckets independent so one cannot throttle the other. */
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
