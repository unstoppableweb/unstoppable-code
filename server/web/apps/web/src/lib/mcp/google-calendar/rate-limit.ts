import { resolveTrustedClientIp } from '@/lib/client-ip';

/**
 * Per-IP rate limiter for the anonymous Google Calendar MCP endpoint.
 *
 * The endpoint is unauthenticated from Canopy's side — it accepts any Google
 * access token and makes one outbound Google API call per request. Without a
 * cap that is an amplification vector and lets a caller launder their IP behind
 * Canopy's production egress. This is a coarse backstop, not the primary
 * defense: the real authorization check is Google's, on the forwarded token.
 *
 * In-memory means per-instance and reset on restart, matching the other
 * in-process limiters in this app. A shared store would be required for strict
 * cross-instance enforcement.
 */

const MAX_REQUESTS_PER_WINDOW = 120;
const WINDOW_MS = 60 * 1000;

interface RateLimitBucket {
  count: number;
  windowStartedAt: number;
}

const buckets = new Map<string, RateLimitBucket>();

// Timestamp of the last full eviction sweep. Bounds map growth on long-lived
// instances; swept at most once per window so per-request cost stays amortized.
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

/** Namespaced keys also support authenticated user/connection proxy limits. */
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
