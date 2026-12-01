import { MEMORY_CONSTANTS } from '@canopy/memory-engine';

// Feedback keeps a cheap bounded local throttle. Paid searches use the shared
// PostgreSQL counter below so adding a web replica cannot multiply the limit.
const WINDOW_MS = 60_000;
const DEFAULT_MAX_TRACKED_USERS = 10_000;

interface Bucket {
  count: number;
  startedAt: number;
}

export interface MemorySearchRateLimitResult {
  limited: boolean;
  unavailable?: boolean;
  /** Seconds until the current window resets; 0 when not limited. */
  retryAfterSeconds: number;
}

function maxTrackedUsers(): number {
  const configured = Number(process.env.MEMORY_SEARCH_RATE_LIMIT_MAX_USERS);
  return Number.isSafeInteger(configured) && configured > 0
    ? configured
    : DEFAULT_MAX_TRACKED_USERS;
}

interface Limiter {
  consume(userId: number, now?: number): MemorySearchRateLimitResult;
  reset(): void;
  bucketCount(): number;
}

function createLimiter(limitPerMinute: number): Limiter {
  const buckets = new Map<number, Bucket>();

  function evictExpired(now: number): void {
    for (const [userId, bucket] of buckets) {
      if (now - bucket.startedAt >= WINDOW_MS) {
        buckets.delete(userId);
      }
    }
  }

  function storeRecentlyUsedBucket(userId: number, bucket: Bucket): void {
    buckets.delete(userId);
    const limit = maxTrackedUsers();
    while (buckets.size >= limit) {
      const oldestUserId = buckets.keys().next().value;
      if (oldestUserId === undefined) break;
      buckets.delete(oldestUserId);
    }
    buckets.set(userId, bucket);
  }

  return {
    consume(userId: number, now = Date.now()): MemorySearchRateLimitResult {
      const bucket = buckets.get(userId);
      if (bucket === undefined || now - bucket.startedAt >= WINDOW_MS) {
        // A window rolled over for this user; sweep other stale buckets too.
        evictExpired(now);
        storeRecentlyUsedBucket(userId, { count: 1, startedAt: now });
        return { limited: false, retryAfterSeconds: 0 };
      }
      if (bucket.count >= limitPerMinute) {
        storeRecentlyUsedBucket(userId, bucket);
        return {
          limited: true,
          retryAfterSeconds: Math.max(
            1,
            Math.ceil((bucket.startedAt + WINDOW_MS - now) / 1000),
          ),
        };
      }
      bucket.count += 1;
      storeRecentlyUsedBucket(userId, bucket);
      return { limited: false, retryAfterSeconds: 0 };
    },
    reset(): void {
      buckets.clear();
    },
    bucketCount(): number {
      return buckets.size;
    },
  };
}

// Feedback writes are cheap (no embed/rerank fan-out) but stay bounded by the
// same per-minute budget on an independent bucket pool, so a feedback burst
// can never starve a user's searches and vice versa.
const feedbackLimiter = createLimiter(
  MEMORY_CONSTANTS.SEARCH_RATE_LIMIT_PER_MIN,
);

export async function consumeMemorySearchRateLimit(
  userId: number,
): Promise<MemorySearchRateLimitResult> {
  try {
    const { prisma } = await import('@/lib/prisma');
    // A single atomic UPSERT serializes concurrent requests for this user across
    // every replica. Server time owns the window; clients cannot reset it.
    const [row] = await prisma.$queryRaw<
      Array<{ request_count: number; retry_after_seconds: number }>
    >`
    INSERT INTO memory_search_rate_limits (user_id, window_started_at, request_count)
    VALUES (${userId}, clock_timestamp(), 1)
    ON CONFLICT (user_id) DO UPDATE SET
      request_count = CASE
        WHEN memory_search_rate_limits.window_started_at <= EXCLUDED.window_started_at - interval '1 minute'
          THEN 1
        ELSE LEAST(memory_search_rate_limits.request_count + 1, ${MEMORY_CONSTANTS.SEARCH_RATE_LIMIT_PER_MIN + 1})
      END,
      window_started_at = CASE
        WHEN memory_search_rate_limits.window_started_at <= EXCLUDED.window_started_at - interval '1 minute'
          THEN EXCLUDED.window_started_at
        ELSE memory_search_rate_limits.window_started_at
      END,
      updated_at = clock_timestamp()
    RETURNING request_count,
      GREATEST(1, CEIL(EXTRACT(EPOCH FROM (window_started_at + interval '1 minute' - clock_timestamp()))))::integer AS retry_after_seconds
  `;
    if (row === undefined)
      throw new Error('Memory search limiter returned no counter');
    const limited =
      row.request_count > MEMORY_CONSTANTS.SEARCH_RATE_LIMIT_PER_MIN;
    return {
      limited,
      retryAfterSeconds: limited ? row.retry_after_seconds : 0,
    };
  } catch {
    // Fail closed before inference, but distinguish an outage from a used quota.
    return { limited: true, retryAfterSeconds: 30, unavailable: true };
  }
}

export function consumeMemoryFeedbackRateLimit(
  userId: number,
  now = Date.now(),
): MemorySearchRateLimitResult {
  return feedbackLimiter.consume(userId, now);
}
