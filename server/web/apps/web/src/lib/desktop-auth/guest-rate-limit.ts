import { resolveTrustedClientIp } from '@/lib/client-ip';

const GUEST_AUTH_RATE_LIMIT_MAX = 30;
const GUEST_AUTH_IP_RATE_LIMIT_MAX = 90;
const GUEST_AUTH_RATE_LIMIT_WINDOW_MS = 60 * 1000;

interface RateLimitBucket {
  count: number;
  windowStartedAt: number;
}

const buckets = new Map<string, RateLimitBucket>();

let lastSweepAt = 0;

export interface GuestAuthRateLimitResult {
  limited: boolean;
  retryAfterSeconds: number;
}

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

  const ipResult = consumeBucket(`ip:${ip}`, GUEST_AUTH_IP_RATE_LIMIT_MAX, now);
  if (ipResult.limited) {
    return ipResult;
  }

  return consumeBucket(
    `ip:${ip}|device:${device}`,
    GUEST_AUTH_RATE_LIMIT_MAX,
    now,
  );
}
