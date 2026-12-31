import { resolveTrustedClientIp } from '@/lib/client-ip';
import { recordDesktopOAuthRequestDiagnostic } from '@/lib/desktop-oauth-diagnostics';

const RATE_LIMIT_MAX = 60;
const UNRESOLVED_IP_RATE_LIMIT_MAX = 600;
const UNRESOLVED_IP_KEY = 'unresolved';
const RATE_LIMIT_WINDOW_MS = 60 * 1000;

interface Bucket {
  count: number;
  windowStartedAt: number;
}

const buckets = new Map<string, Bucket>();
let lastSweepAt = 0;

export interface DesktopAuthRateLimitResult {
  limited: boolean;
  retryAfterSeconds: number;
}

function sweep(now: number): void {
  if (now - lastSweepAt < RATE_LIMIT_WINDOW_MS) return;
  lastSweepAt = now;
  for (const [key, bucket] of buckets) {
    if (now - bucket.windowStartedAt >= RATE_LIMIT_WINDOW_MS) {
      buckets.delete(key);
    }
  }
}

let lastUnknownIpNoticeAt = 0;

export function consumeDesktopAuthRateLimit(
  request: Pick<Request, 'headers'>,
): DesktopAuthRateLimitResult {
  const now = Date.now();
  sweep(now);
  const ip = resolveTrustedClientIp(request);
  if (!ip) {
    if (now - lastUnknownIpNoticeAt >= RATE_LIMIT_WINDOW_MS) {
      lastUnknownIpNoticeAt = now;
      recordDesktopOAuthRequestDiagnostic(
        'warn',
        'desktop_auth_rate_limit.client_ip_unresolved',
      );
    }
    return consumeBucket(UNRESOLVED_IP_KEY, UNRESOLVED_IP_RATE_LIMIT_MAX, now);
  }
  return consumeBucket(`ip:${ip}`, RATE_LIMIT_MAX, now);
}

function consumeBucket(
  key: string,
  max: number,
  now: number,
): DesktopAuthRateLimitResult {
  const existing = buckets.get(key);
  if (!existing || now - existing.windowStartedAt >= RATE_LIMIT_WINDOW_MS) {
    buckets.set(key, { count: 1, windowStartedAt: now });
    return { limited: false, retryAfterSeconds: 0 };
  }
  if (existing.count >= max) {
    return {
      limited: true,
      retryAfterSeconds: Math.max(
        1,
        Math.ceil(
          (existing.windowStartedAt + RATE_LIMIT_WINDOW_MS - now) / 1000,
        ),
      ),
    };
  }
  existing.count += 1;
  return { limited: false, retryAfterSeconds: 0 };
}

export function resetDesktopAuthRateLimitForTests(): void {
  buckets.clear();
  lastSweepAt = 0;
  lastUnknownIpNoticeAt = 0;
}
