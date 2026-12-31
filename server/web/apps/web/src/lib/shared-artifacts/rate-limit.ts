export interface SharedArtifactRateLimiter {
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

export const sharedArtifactContentReadPodLimiter =
  createSharedArtifactConcurrencyLimiter({ limit: 32 });
export const sharedArtifactContentReadViewerLimiter =
  createSharedArtifactConcurrencyLimiter({ limit: 4 });
export const sharedArtifactContentReadIpLimiter =
  createSharedArtifactConcurrencyLimiter({ limit: 8 });

const MINUTE = 60_000;

export const sharedArtifactPublicReadIpLimiter =
  createSharedArtifactRateLimiter({
    limit: 120,
    windowMs: MINUTE,
    maxKeys: 10_000,
  });
export const sharedArtifactPublicReadArtifactLimiter =
  createSharedArtifactRateLimiter({
    limit: 600,
    windowMs: MINUTE,
    maxKeys: 10_000,
  });
export const sharedArtifactReportIpLimiter = createSharedArtifactRateLimiter({
  limit: 10,
  windowMs: MINUTE,
  maxKeys: 10_000,
});
export const sharedArtifactReportArtifactLimiter =
  createSharedArtifactRateLimiter({
    limit: 30,
    windowMs: MINUTE,
    maxKeys: 10_000,
  });
export const sharedArtifactReportUserLimiter = createSharedArtifactRateLimiter({
  limit: 20,
  windowMs: MINUTE,
  maxKeys: 10_000,
});

export const sharedArtifactCardIpLimiter = createSharedArtifactRateLimiter({
  limit: 600,
  windowMs: MINUTE,
  maxKeys: 10_000,
});
export const sharedArtifactCardArtifactLimiter =
  createSharedArtifactRateLimiter({
    limit: 60,
    windowMs: MINUTE,
    maxKeys: 10_000,
  });
export const sharedArtifactCardRenderPodLimiter =
  createSharedArtifactConcurrencyLimiter({ limit: 4 });

export const liveArtifactViewerCodeIpLimiter = createSharedArtifactRateLimiter({
  limit: 30,
  windowMs: MINUTE,
  maxKeys: 10_000,
});
export const liveArtifactViewerCodeUserLimiter =
  createSharedArtifactRateLimiter({
    limit: 30,
    windowMs: MINUTE,
    maxKeys: 10_000,
  });
export const liveArtifactViewerCodeArtifactLimiter =
  createSharedArtifactRateLimiter({
    limit: 300,
    windowMs: MINUTE,
    maxKeys: 10_000,
  });
