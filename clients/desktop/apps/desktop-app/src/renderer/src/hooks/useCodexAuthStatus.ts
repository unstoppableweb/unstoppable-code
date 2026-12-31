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

const AUTH_STATUS_CACHE_TTL_MS = 60_000;

let cache: CachedAuthStatus | null = null;
let pending: Promise<AgentProviderAuthStatus> | null = null;
let requestVersion = 0;
let cacheEpoch = 0;
const subscribers = new Set<() => void>();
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

export function invalidateCodexAuthStatusCache(): void {
  requestVersion += 1;
  cache = null;
  pending = null;
  cacheEpoch += 1;
  subscribers.forEach((subscriber) => subscriber());
}

export function useCodexAuthStatus(
  refreshKey: number = 0,
  options: {
    enabled?: boolean;
  } = {},
): AgentProviderAuthStatus | null {
  const enabled = options.enabled !== false;
  const [status, setStatus] = useState<AgentProviderAuthStatus | null>(
    readFreshCachedStatus,
  );
  const [observedCacheEpoch, setObservedCacheEpoch] = useState(cacheEpoch);
  const lastRefreshKeyRef = useRef(refreshKey);
  const lastCacheEpochRef = useRef(observedCacheEpoch);

  useEffect(() => {
    const subscriber = (): void => {
      setStatus(null);
      setObservedCacheEpoch(cacheEpoch);
    };
    subscribers.add(subscriber);
    confirmedStatusListeners.add(setStatus);
    return (): void => {
      subscribers.delete(subscriber);
      confirmedStatusListeners.delete(setStatus);
    };
  }, []);

  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;
    const refreshKeyChanged = refreshKey !== lastRefreshKeyRef.current;
    const cacheInvalidated = observedCacheEpoch !== lastCacheEpochRef.current;
    const bypassCache = refreshKeyChanged || cacheInvalidated;
    lastRefreshKeyRef.current = refreshKey;
    lastCacheEpochRef.current = observedCacheEpoch;
    if (refreshKeyChanged) {
      requestVersion += 1;
      pending = null;
    }
    if (bypassCache) {
      setStatus(null);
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
        .getCodexAuthStatus(bypassCache ? { forceRefresh: true } : undefined)
        .then((s: AgentProviderAuthStatus) => {
          if (
            activeRequestVersion === requestVersion &&
            s.probeFailed !== true
          ) {
            cache = { status: s, cachedAtMs: Date.now() };
            confirmedStatusListeners.forEach((listener) => listener(s));
          }
          if (activeRequestVersion === requestVersion) {
            observeRuntimeAuthProbe('codex', probe, s);
          }
          return s;
        })
        .catch((): AgentProviderAuthStatus => {
          const fallback: AgentProviderAuthStatus = {
            authenticated: false,
            accountLabel: null,
            detail: null,
            error: 'Failed to check Codex status.',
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
  }, [enabled, observedCacheEpoch, refreshKey]);

  return status;
}
