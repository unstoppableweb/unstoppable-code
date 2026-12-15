/**
 * Per-process fixed-window limiters for the shared artifact read and report
 * routes (CAN-8016), and the content route's per-viewer concurrency cap
 * (CAN-8014). They hold per pod, not across pods; the database-backed
 * bounds are P15 (staged uploads), P16 (reports per artifact) and the P9
 * viewer cap. Each map is bounded: past `maxKeys`, expired windows are
 * dropped first and then the oldest keys, so unknown keys cannot grow memory.
 */

export interface SharedArtifactRateLimiter {
  /** Consumes one unit for `key`; the seconds to wait when over the limit. */
  consume(
    key: string,
    now?: number,
  ): { ok: true } | { ok: false; retryAfterSeconds: number };
  reset(): void;
}

export function createSharedArtifactRateLimiter(options: {
  readonly limit: number;
  readonly windowMs: number;
  readonly maxKeys: number;
}): SharedArtifactRateLimiter {
  const windows = new Map<string, { start: number; count: number }>();
  function evict(now: number): void {
    for (const [key, window] of windows) {
      if (now - window.start >= options.windowMs) windows.delete(key);
    }
    // Insertion order is age order; drop the oldest until under the cap.
    for (const key of windows.keys()) {
      if (windows.size < options.maxKeys) break;
      windows.delete(key);
    }
  }
  return {
    consume(key, now = Date.now()) {
      let window = windows.get(key);
      if (window === undefined || now - window.start >= options.windowMs) {
        if (window !== undefined) windows.delete(key);
        if (windows.size >= options.maxKeys) evict(now);
        window = { start: now, count: 0 };
        windows.set(key, window);
      }
      if (window.count >= options.limit) {
        return {
          ok: false,
          retryAfterSeconds: Math.max(
            1,
            Math.ceil((window.start + options.windowMs - now) / 1000),
          ),
        };
      }
      window.count += 1;
      return { ok: true };
    },
    reset() {
      windows.clear();
    },
  };
}

/**
 * A per-process cap on what one key holds at once (CAN-8014). `acquire`
 * answers a release function, or null at the cap; release is idempotent.
 * A key is dropped once it holds nothing, so the map holds only keys with a
 * slot taken, at most the pod's in-flight read cap.
 */
export interface SharedArtifactConcurrencyLimiter {
  acquire(key: string): (() => void) | null;
  reset(): void;
}

export function createSharedArtifactConcurrencyLimiter(options: {
  readonly limit: number;
}): SharedArtifactConcurrencyLimiter {
  let held = new Map<string, number>();
  return {
    acquire(key) {
      // A release from before a reset never touches the new map.
      const counts = held;
      const count = counts.get(key) ?? 0;
      if (count >= options.limit) return null;
      counts.set(key, count + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const remaining = (counts.get(key) ?? 1) - 1;
        if (remaining > 0) counts.set(key, remaining);
        else counts.delete(key);
      };
    },
    reset() {
      held = new Map();
    },
  };
}

/**
 * Content reads this pod holds at once, all under one key, from decryption
 * until the reader has taken the last chunk of the body or cancelled it; past
 * it, 503. Their bytes are bounded too (`sharedArtifactReadBudget`), so a pod
 * holds at most 32 small reads or about ten 8 MiB ones.
 */
export const sharedArtifactContentReadPodLimiter =
  createSharedArtifactConcurrencyLimiter({ limit: 32 });
/**
 * Content reads one viewer holds at once on this pod: a signed-in viewer by
 * user, a signed-out one by client IP and artifact. Released with the pod's
 * read slot.
 */
export const sharedArtifactContentReadViewerLimiter =
  createSharedArtifactConcurrencyLimiter({ limit: 4 });
/**
 * Content reads one signed-out client IP holds at once on this pod, across
 * artifacts, so naming more public links buys no more of the pod's slots.
 */
export const sharedArtifactContentReadIpLimiter =
  createSharedArtifactConcurrencyLimiter({ limit: 8 });

const MINUTE = 60_000;

/** Signed-out content reads per client IP, before any artifact read. */
export const sharedArtifactPublicReadIpLimiter =
  createSharedArtifactRateLimiter({
    limit: 120,
    windowMs: MINUTE,
    maxKeys: 10_000,
  });
/** Public-link content reads per artifact, keyed only after authorization. */
export const sharedArtifactPublicReadArtifactLimiter =
  createSharedArtifactRateLimiter({
    limit: 600,
    windowMs: MINUTE,
    maxKeys: 10_000,
  });
/** Signed-out reports per client IP, before any lookup. */
export const sharedArtifactReportIpLimiter = createSharedArtifactRateLimiter({
  limit: 10,
  windowMs: MINUTE,
  maxKeys: 10_000,
});
/** Reports per artifact, keyed only after authorization. */
export const sharedArtifactReportArtifactLimiter =
  createSharedArtifactRateLimiter({
    limit: 30,
    windowMs: MINUTE,
    maxKeys: 10_000,
  });
/** Reports per signed-in user, on both the route and the operation. */
export const sharedArtifactReportUserLimiter = createSharedArtifactRateLimiter({
  limit: 20,
  windowMs: MINUTE,
  maxKeys: 10_000,
});

/**
 * Link preview card requests per client IP, before any lookup: their own
 * budget, apart from content reads, since unfurlers fetch from a few shared
 * addresses and a burst of previews mustn't spend an address's reads.
 */
export const sharedArtifactCardIpLimiter = createSharedArtifactRateLimiter({
  limit: 600,
  windowMs: MINUTE,
  maxKeys: 10_000,
});
/**
 * Card renders per artifact, keyed only after authorization. Low: unfurls
 * of one artifact are few and cacheable, and the pod renders only four
 * cards at once.
 */
export const sharedArtifactCardArtifactLimiter =
  createSharedArtifactRateLimiter({
    limit: 60,
    windowMs: MINUTE,
    maxKeys: 10_000,
  });
/**
 * Card renders this pod runs at once, all under one key; past it, 503. A
 * render is CPU-bound and holds a decoded poster and canvas, so few run.
 */
export const sharedArtifactCardRenderPodLimiter =
  createSharedArtifactConcurrencyLimiter({ limit: 4 });
