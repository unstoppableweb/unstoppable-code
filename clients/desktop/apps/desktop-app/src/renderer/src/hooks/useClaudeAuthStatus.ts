import { useEffect, useRef, useState } from 'react';
import type { AgentProviderAuthStatus } from '@canopy/desktop-shared/types';
import {
  beginRuntimeAuthProbe,
  observeRuntimeAuthProbe,
} from '@/lib/runtime-probe-outcomes';

interface CachedAuthStatus {
  status: AgentProviderAuthStatus;
  cachedAtMs: number;
}

// Bound how long a confirmed status is reused so a stale negative can never
// outlive the condition that produced it; failed probes are never cached.
const AUTH_STATUS_CACHE_TTL_MS = 60_000;

let cache: CachedAuthStatus | null = null;
/**
 * The last confirmed status, whatever its age. A surface that only shows the
 * account (`keepLastKnownOnMount`) starts from it while a forced re-check
 * runs, so reopening it does not flash "Checking". A sign-in change clears
 * it with the cache.
 */
let lastKnown: AgentProviderAuthStatus | null = null;
let pending: Promise<AgentProviderAuthStatus> | null = null;
let requestVersion = 0;
let cacheEpoch = 0;
const subscribers = new Set<() => void>();
/**
 * Every mounted reader, told each confirmed status as it lands. One surface
 * can ask for a fresh check (Settings, Providers' Claude row does on mount)
 * while another on the same page still shows the status it read earlier;
 * this keeps them on the same answer without a second check.
 */
const confirmedStatusListeners = new Set<
  (status: AgentProviderAuthStatus) => void
>();

function readFreshCachedStatus(): AgentProviderAuthStatus | null {
  if (!cache) {
    return null;
  }
  if (Date.now() - cache.cachedAtMs > AUTH_STATUS_CACHE_TTL_MS) {
    return null;
  }
  return cache.status;
}

export function invalidateClaudeAuthStatusCache(): void {
  requestVersion += 1;
  cache = null;
  lastKnown = null;
  pending = null;
  cacheEpoch += 1;
  subscribers.forEach((subscriber) => subscriber());
}

export function useClaudeAuthStatus(
  refreshKey: number = 0,
  options: {
    forceRefreshOnMount?: boolean;
    /**
     * With `forceRefreshOnMount`: show the last confirmed status while the
     * re-check runs, instead of none. For a surface that displays the
     * account; a surface that gates on the status leaves this off.
     */
    keepLastKnownOnMount?: boolean;
    /**
     * Off: no status read is started. A fresh cached status still shows, and
     * the reader follows every status another reader confirms.
     */
    enabled?: boolean;
  } = {},
): AgentProviderAuthStatus | null {
  const enabled = options.enabled !== false;
  const [status, setStatus] = useState<AgentProviderAuthStatus | null>(() =>
    options.forceRefreshOnMount === true
      ? options.keepLastKnownOnMount === true
        ? lastKnown
        : null
      : readFreshCachedStatus(),
  );
  const [observedCacheEpoch, setObservedCacheEpoch] = useState(cacheEpoch);
  const lastRefreshKeyRef = useRef(refreshKey);
  const lastCacheEpochRef = useRef(observedCacheEpoch);
  const mountedRef = useRef(false);

  useEffect(() => {
    const subscriber = (): void => {
      // The sign-in changed: what this reader showed no longer holds. A
      // reader that reads re-checks below; one that doesn't waits for a read.
      setStatus(null);
      setObservedCacheEpoch(cacheEpoch);
    };
    subscribers.add(subscriber);
    confirmedStatusListeners.add(setStatus);
    return (): void => {
      subscribers.delete(subscriber);
      confirmedStatusListeners.delete(setStatus);
      // A reader that is kept and shown again (a Settings page) asks for its
      // fresh check again, as it did each time it was mounted.
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;
    const forceRefreshOnMount =
      !mountedRef.current && options.forceRefreshOnMount === true;
    const refreshKeyChanged = refreshKey !== lastRefreshKeyRef.current;
    const cacheInvalidated = observedCacheEpoch !== lastCacheEpochRef.current;
    const bypassCache =
      refreshKeyChanged || cacheInvalidated || forceRefreshOnMount;
    lastRefreshKeyRef.current = refreshKey;
    lastCacheEpochRef.current = observedCacheEpoch;
    mountedRef.current = true;
    // Read before the forced re-check below, which only this mount asked for.
    const keptStatus =
      forceRefreshOnMount &&
      !refreshKeyChanged &&
      !cacheInvalidated &&
      options.keepLastKnownOnMount === true
        ? lastKnown
        : null;
    if (refreshKeyChanged || forceRefreshOnMount) {
      requestVersion += 1;
      cache = null;
      pending = null;
    }
    if (bypassCache) {
      setStatus(keptStatus);
    }
    const freshCachedStatus = readFreshCachedStatus();
    if (freshCachedStatus && !bypassCache) {
      setStatus(freshCachedStatus);
      return (): void => {
        cancelled = true;
      };
    }
    if (!pending) {
      const activeRequestVersion = requestVersion;
      const probe = beginRuntimeAuthProbe();
      const promise = window.api
        // A deliberate refresh (post-sign-in / cache invalidation) bypasses the
        // main-process TTL cache too so the re-probe reflects the new state.
        .getClaudeAuthStatus(bypassCache ? { forceRefresh: true } : undefined)
        .then((s: AgentProviderAuthStatus) => {
          // Never persist an inconclusive probe — it must re-probe, not stick.
          if (
            activeRequestVersion === requestVersion &&
            s.probeFailed !== true
          ) {
            cache = { status: s, cachedAtMs: Date.now() };
            lastKnown = s;
            confirmedStatusListeners.forEach((listener) => listener(s));
          }
          // Observed per request, so consumers sharing it count once. A rejected
          // invoke lands in the catch below and is never an observation.
          if (activeRequestVersion === requestVersion) {
            observeRuntimeAuthProbe('claude', probe, s);
          }
          return s;
        })
        .catch((): AgentProviderAuthStatus => {
          // A rejected invoke is itself an inconclusive probe: mark it
          // probeFailed so it reads as "unknown" (hidden toggle), and do not
          // cache it so the next render re-probes.
          const fallback: AgentProviderAuthStatus = {
            authenticated: false,
            accountLabel: null,
            detail: null,
            error: 'Failed to check Claude status.',
            probeFailed: true,
          };
          return fallback;
        })
        .finally(() => {
          if (pending === promise) {
            pending = null;
          }
        });
      pending = promise;
    }
    void pending.then((value) => {
      if (!cancelled) {
        setStatus(value);
      }
    });
    return (): void => {
      cancelled = true;
    };
  }, [
    enabled,
    observedCacheEpoch,
    options.forceRefreshOnMount,
    options.keepLastKnownOnMount,
    refreshKey,
  ]);

  return status;
}
