import { useEffect, useState } from 'react';
import type {
  AiCreditsScopeRequest,
  NativeAiCreditsAvailability,
} from '@canopy/desktop-shared/types';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import {
  notifyAiCreditsAvailabilityInvalidation,
  subscribeAiCreditsAvailabilityInvalidation,
} from '@/lib/ai-credits-availability-events';
import { useStableAiCreditsScope } from '@/lib/aiCreditsScope';

export interface AiCreditsAvailability {
  workOwner?: WorkOwner;
  stale?: boolean;
  eligible: boolean;
  loading: boolean;
  inconclusive: boolean;
}

interface CachedAvailability {
  workOwner?: WorkOwner;
  eligible: boolean;
  inconclusive: boolean;
}

interface ScopeEntry {
  cache: CachedAvailability | null;
  cacheTimestamp: number;
  pending: Promise<CachedAvailability> | null;
  consecutiveInconclusiveReads: number;
}

const entries = new Map<string, ScopeEntry>();
let requestVersion = 0;

function entryFor(key: string): ScopeEntry {
  let entry = entries.get(key);
  if (!entry) {
    entry = {
      cache: null,
      cacheTimestamp: 0,
      pending: null,
      consecutiveInconclusiveReads: 0,
    };
    entries.set(key, entry);
  }
  return entry;
}

const CACHE_TTL_MS = 60_000;

const INCONCLUSIVE_RETRY_MS = 10_000;

const INCONCLUSIVE_RETRY_BACKOFF_MS = [
  INCONCLUSIVE_RETRY_MS,
  30_000,
  CACHE_TTL_MS,
] as const;

function inconclusiveRetryDelayMs(entry: ScopeEntry): number {
  const index = Math.min(
    Math.max(entry.consecutiveInconclusiveReads - 1, 0),
    INCONCLUSIVE_RETRY_BACKOFF_MS.length - 1,
  );
  return INCONCLUSIVE_RETRY_BACKOFF_MS[index] ?? CACHE_TTL_MS;
}

function recordReadOutcome(entry: ScopeEntry, inconclusive: boolean): void {
  entry.consecutiveInconclusiveReads = inconclusive
    ? entry.consecutiveInconclusiveReads + 1
    : 0;
}

function isCacheFresh(entry: ScopeEntry | undefined): boolean {
  if (!entry || entry.cache === null) return false;
  const ttl = entry.cache.inconclusive
    ? inconclusiveRetryDelayMs(entry)
    : CACHE_TTL_MS;
  return Date.now() - entry.cacheTimestamp < ttl;
}

export function invalidateAiCreditsAvailabilityCache(): void {
  requestVersion += 1;
  entries.clear();
  notifyAiCreditsAvailabilityInvalidation();
}

if (typeof window !== 'undefined') {
  window.addEventListener(
    CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT,
    invalidateAiCreditsAvailabilityCache,
  );
}

function computeEligible(availability: NativeAiCreditsAvailability): boolean {
  return availability.personalEligible || availability.orgSpendable;
}

function ensurePendingRead(
  key: string,
  scope?: AiCreditsScopeRequest,
): Promise<CachedAvailability> {
  const entry = entryFor(key);
  if (!entry.pending) {
    const activeRequestVersion = requestVersion;
    const settle = (result: CachedAvailability): CachedAvailability => {
      if (
        activeRequestVersion === requestVersion &&
        entries.get(key) === entry
      ) {
        entry.cache = result;
        entry.cacheTimestamp = Date.now();
        recordReadOutcome(entry, result.inconclusive);
      }
      return result;
    };
    const promise = window.api
      .loadNativeAiCreditsAvailability(scope)
      .then((native): CachedAvailability =>
        settle({
          eligible: computeEligible(native),
          inconclusive: native.inconclusive === true,
          ...(native.workOwner ? { workOwner: native.workOwner } : {}),
        }),
      )
      .catch((): CachedAvailability =>
        settle({ eligible: false, inconclusive: true }),
      )
      .finally(() => {
        if (entry.pending === promise) {
          entry.pending = null;
        }
      });
    entry.pending = promise;
  }
  return entry.pending;
}
function toAvailability(
  value: CachedAvailability | null,
): AiCreditsAvailability {
  return {
    eligible: value?.eligible ?? false,
    loading: value === null,
    inconclusive: value?.inconclusive ?? false,
    ...(value?.workOwner ? { workOwner: value.workOwner } : {}),
  };
}

function keepSameAvailability(
  previous: { key: string; value: CachedAvailability } | null,
  key: string,
  value: CachedAvailability,
): { key: string; value: CachedAvailability } {
  return previous?.key === key && previous.value === value
    ? previous
    : { key, value };
}

export function useAiCreditsAvailability(
  scope?: AiCreditsScopeRequest,
): AiCreditsAvailability {
  const { scope: stableScope, key } = useStableAiCreditsScope(scope);
  const [availability, setAvailability] = useState<{
    key: string;
    value: CachedAvailability;
  } | null>(() => {
    const entry = entries.get(key);
    return entry?.cache && isCacheFresh(entry)
      ? { key, value: entry.cache }
      : null;
  });
  const [refreshSignal, setRefreshSignal] = useState(0);

  useEffect(() => {
    const notify = (): void => setRefreshSignal((n) => n + 1);
    return subscribeAiCreditsAvailabilityInvalidation(notify);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const entry = entryFor(key);
    if (entry.cache && isCacheFresh(entry)) {
      const fresh = entry.cache;
      setAvailability((previous) => keepSameAvailability(previous, key, fresh));
      return (): void => {
        cancelled = true;
      };
    }
    entry.cache = null;
    void ensurePendingRead(key, stableScope).then((value) => {
      if (!cancelled) {
        setAvailability((previous) =>
          keepSameAvailability(previous, key, value),
        );
      }
    });
    return (): void => {
      cancelled = true;
    };
  }, [key, stableScope, refreshSignal]);

  const current = availability?.key === key ? availability.value : null;
  const entry = entries.get(key);
  const stale =
    current !== null && (entry?.cache !== current || !isCacheFresh(entry));

  useEffect(() => {
    if (current === null || current.inconclusive) return undefined;
    const cached = entries.get(key);
    if (!cached) return undefined;
    const timer = setTimeout(
      () => setRefreshSignal((n) => n + 1),
      Math.max(0, cached.cacheTimestamp + CACHE_TTL_MS - Date.now()),
    );
    return (): void => clearTimeout(timer);
  }, [current, key, stale]);

  useEffect(() => {
    if (current?.inconclusive !== true) return undefined;
    const entry = entryFor(key);
    const timer = setTimeout(() => {
      if (entry.cache?.inconclusive === true) {
        entry.cache = null;
        entry.cacheTimestamp = 0;
      }
      setRefreshSignal((n) => n + 1);
    }, inconclusiveRetryDelayMs(entry));
    return (): void => clearTimeout(timer);
  }, [current, key]);

  return { ...toAvailability(current), stale };
}
