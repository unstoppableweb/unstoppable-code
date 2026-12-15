import { resolveTrustedClientIp } from '@/lib/client-ip';
import { recordDesktopOAuthRequestDiagnostic } from '@/lib/desktop-oauth-diagnostics';

// Coarse per-IP backstop for the unauthenticated in-app desktop sign-in
// endpoints (CAN-10018). Better Auth's limiter covers only its own `/api/auth`
// handler and the per-email policy limits; flow creation and the email steps
// are custom routes, so they get this. The primary defences are the 256-bit
// codes and Better Auth's own limits; this only stops one client hammering.
// In-memory, so per instance and reset on restart, like the mobile and guest
// limiters.
const RATE_LIMIT_MAX = 60;
// Shared cap for every request whose client IP can't be resolved. Generous,
// so one caller can't lock everyone out quickly, but finite, so an ingress
// that drops the client IP never leaves these endpoints unbounded.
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
    // No trusted client IP means the ingress isn't forwarding it. These
    // clients share one generous bucket: a per-client cap is impossible, and
    // none at all would leave flow creation unbounded. Logged, sampled, so a
    // misconfigured proxy is visible.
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

/** Test-only reset hook. */
export function resetDesktopAuthRateLimitForTests(): void {
  buckets.clear();
  lastSweepAt = 0;
  lastUnknownIpNoticeAt = 0;
}
