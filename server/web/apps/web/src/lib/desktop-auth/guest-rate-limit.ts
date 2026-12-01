import { resolveTrustedClientIp } from '@/lib/client-ip';

// In-memory rate limiter for the unauthenticated guest mint and guest-link-ticket
// endpoints. Better Auth's own rate limiter only covers its `/api/auth/*`
// handler, not these custom routes, so they get their own coarse backstop.
//
// Forked from `src/lib/mobile/rate-limit.ts`. Two buckets are enforced per
// request:
//   1. A per-(IP + device) bucket so many distinct devices behind one
//      shared/NAT egress IP are not throttled by each other, while a single
//      device hammering the endpoint is still capped.
//   2. A coarser IP-only backstop bucket. The mint route is unauthenticated and
//      creates a real `User` + `UserApiKey` per call, and `clientDeviceId` is
//      attacker-controlled — without an IP-only cap, rotating the device id per
//      request yields a fresh per-device bucket every time and bypasses the
//      per-device cap entirely, letting one IP mint unbounded guest rows. The
//      IP-only cap is higher than the per-device cap so legitimate NAT sharing
//      still works, but total requests from one IP are bounded regardless of
//      how many device ids it presents.
//
// In-memory means per-instance and reset on restart; a shared store (e.g.
// Redis) would be required for strict cross-instance enforcement.
const GUEST_AUTH_RATE_LIMIT_MAX = 30;
// Backstop that device rotation cannot escape. Generous enough for real NAT
// egress sharing, bounded enough to cap abuse from a single source IP.
const GUEST_AUTH_IP_RATE_LIMIT_MAX = 90;
const GUEST_AUTH_RATE_LIMIT_WINDOW_MS = 60 * 1000;

interface RateLimitBucket {
  count: number;
  windowStartedAt: number;
}

const buckets = new Map<string, RateLimitBucket>();

// Timestamp of the last full eviction sweep. Bounds map growth on long-lived
// instances: the mint endpoint is unauthenticated with an attacker-controlled
// device id, so distinct keys would otherwise accumulate for the process
// lifetime. Swept at most once per window so per-request cost stays amortized.
let lastSweepAt = 0;

export interface GuestAuthRateLimitResult {
  limited: boolean;
  retryAfterSeconds: number;
}

/**
 * Drop buckets whose window has fully elapsed. Runs at most once per window so
 * the O(n) scan is amortized to a negligible per-request cost.
 */
function sweepExpiredBuckets(now: number): void {
  if (now - lastSweepAt < GUEST_AUTH_RATE_LIMIT_WINDOW_MS) {
    return;
  }
  lastSweepAt = now;
  for (const [key, bucket] of buckets) {
    if (now - bucket.windowStartedAt >= GUEST_AUTH_RATE_LIMIT_WINDOW_MS) {
      buckets.delete(key);
    }
  }
}

/**
 * Consume one unit against a single named bucket. Increments the bucket and
 * reports whether the request should be rejected.
 */
function consumeBucket(
  key: string,
  max: number,
  now: number,
): GuestAuthRateLimitResult {
  const existing = buckets.get(key);

  if (
    !existing ||
    now - existing.windowStartedAt >= GUEST_AUTH_RATE_LIMIT_WINDOW_MS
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
          (existing.windowStartedAt + GUEST_AUTH_RATE_LIMIT_WINDOW_MS - now) /
            1000,
        ),
      ),
    };
  }

  existing.count += 1;
  return { limited: false, retryAfterSeconds: 0 };
}

export function consumeGuestAuthRateLimit(
  request: Request,
  clientDeviceId: string | null,
): GuestAuthRateLimitResult {
  const now = Date.now();
  sweepExpiredBuckets(now);
  const ip = resolveTrustedClientIp(request) ?? 'unknown';
  const device = clientDeviceId?.trim() || 'unknown';

  // IP-only backstop first: device rotation cannot escape this bucket.
  const ipResult = consumeBucket(`ip:${ip}`, GUEST_AUTH_IP_RATE_LIMIT_MAX, now);
  if (ipResult.limited) {
    return ipResult;
  }

  // Per-(IP + device) bucket. May report `limited` after the IP bucket was
  // already incremented for this request; that only makes the backstop more
  // conservative, which is acceptable for a coarse limiter.
  return consumeBucket(
    `ip:${ip}|device:${device}`,
    GUEST_AUTH_RATE_LIMIT_MAX,
    now,
  );
}
