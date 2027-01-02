import { useCallback, useEffect, useState } from 'react';
import type {
  AiCreditsRoutingMode,
  AiCreditsScopeRequest,
  CanopyCloudAiCreditsState,
} from '@canopy/desktop-shared/types';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import {
  aiCreditsScopeKey,
  readNavigationScopeKey,
  useStableAiCreditsScope,
} from '@/lib/aiCreditsScope';
import { mayChangeCanopyCloudIdentity } from '@/lib/canopyCloudAccountChange';

export interface AiCreditsUsage {
  state: CanopyCloudAiCreditsState | null;
  routingMode: AiCreditsRoutingMode | null;
  lastUpdatedAt: number | null;
  loading: boolean;
  refreshing: boolean;
  refresh: () => void;
  readVersion: number | null;
  pendingPositiveCredits: number | null;
}

interface Snapshot {
  accountGeneration: number;
  identityGeneration: number;
  requestVersion: number;
  state: CanopyCloudAiCreditsState | null;
  routingMode: AiCreditsRoutingMode | null;
  lastUpdatedAt: number | null;
}

interface ScopeEntry {
  cache: Snapshot | null;
  cacheTimestamp: number;
  pending: Promise<Snapshot> | null;
}

const entries = new Map<string, ScopeEntry>();
let requestVersion = 0;
let accountGeneration = 0;
let identityGeneration = 0;

export function currentAiCreditsUsageRequestVersion(): number {
  return requestVersion;
}

function entryFor(key: string): ScopeEntry {
  let entry = entries.get(key);
  if (!entry) {
    entry = { cache: null, cacheTimestamp: 0, pending: null };
    entries.set(key, entry);
  }
  return entry;
}

const subscribers = new Set<() => void>();

const CACHE_TTL_MS = 60_000;

function isCacheFresh(entry: ScopeEntry | undefined): boolean {
  return (
    entry !== undefined &&
    entry.cache !== null &&
    Date.now() - entry.cacheTimestamp < CACHE_TTL_MS
  );
}

export function invalidateAiCreditsUsageCache(): void {
  requestVersion += 1;
  entries.forEach((entry) => {
    entry.cacheTimestamp = 0;
    entry.pending = null;
  });
  subscribers.forEach((notify) => notify());
}

export function refreshAiCreditsUsage(): void {
  const navigationKey = aiCreditsScopeKey(undefined, readNavigationScopeKey());
  const key =
    navigationKey === 'nav|personal' ? 'wallet|personal' : navigationKey;
  if (entries.get(key)?.pending) {
    return;
  }
  invalidateAiCreditsUsageCache();
}

export const AI_CREDITS_SETTLEMENT_REFRESH_DELAYS_MS: readonly number[] = [
  0, 1_500, 4_000,
];

let settlementTimers: ReturnType<typeof setTimeout>[] = [];

export function refreshAiCreditsAfterChargedTurn(): void {
  settlementTimers.forEach(clearTimeout);
  settlementTimers = AI_CREDITS_SETTLEMENT_REFRESH_DELAYS_MS.map((delay) =>
    setTimeout(invalidateAiCreditsUsageCache, delay),
  );
}

if (typeof window !== 'undefined') {
  window.addEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, (event) => {
    accountGeneration += 1;
    if (mayChangeCanopyCloudIdentity(event)) identityGeneration += 1;
    entries.clear();
    settlementTimers.forEach(clearTimeout);
    settlementTimers = [];
    invalidateAiCreditsUsageCache();
  });
}

function preserveBalanceAfterFailedRefresh(
  previousState: CanopyCloudAiCreditsState | null,
  nextState: CanopyCloudAiCreditsState | null,
): CanopyCloudAiCreditsState | null {
  if (
    !previousState?.connected ||
    !previousState.balance ||
    !nextState?.connected ||
    !nextState.error ||
    nextState.balance ||
    !nextState.email ||
    previousState.email !== nextState.email
  ) {
    return nextState;
  }

  return { ...nextState, balance: previousState.balance };
}

async function readSnapshot(
  previousState: CanopyCloudAiCreditsState | null,
  scope: AiCreditsScopeRequest | undefined,
  versionAtRead: number,
): Promise<Snapshot> {
  const generationAtRead = accountGeneration;
  const identityAtRead = identityGeneration;
  const loadCredits = window.api?.loadCanopyCloudAiCredits;
  const loadPreferences = window.api?.loadPreferences;

  const [state, routingMode] = await Promise.all([
    typeof loadCredits === 'function'
      ? loadCredits(scope).catch((): CanopyCloudAiCreditsState | null => null)
      : Promise.resolve<CanopyCloudAiCreditsState | null>(null),
    typeof loadPreferences === 'function'
      ? loadPreferences()
          .then(
            (prefs): AiCreditsRoutingMode | null =>
              prefs.aiCreditsRoutingMode ?? 'off',
          )
          .catch((): AiCreditsRoutingMode | null => null)
      : Promise.resolve<AiCreditsRoutingMode | null>('off'),
  ]);

  return {
    accountGeneration: generationAtRead,
    identityGeneration: identityAtRead,
    requestVersion: versionAtRead,
    state: preserveBalanceAfterFailedRefresh(previousState, state),
    routingMode,
    lastUpdatedAt: state?.balance && state.error === null ? Date.now() : null,
  };
}

export interface AiCreditsUsageOptions {
  readonly personalWallet?: boolean;
  readonly enabled?: boolean;
}

export function useAiCreditsUsage(
  scope?: AiCreditsScopeRequest,
  { enabled = true, personalWallet = false }: AiCreditsUsageOptions = {},
): AiCreditsUsage {
  const { scope: stableScope, key: scopeKey } = useStableAiCreditsScope(scope);
  const key =
    personalWallet || scopeKey === 'nav|personal'
      ? 'wallet|personal'
      : scopeKey;
  const [keyedSnapshot, setKeyedSnapshot] = useState<{
    key: string;
    value: Snapshot;
  } | null>(() => {
    const entry = entries.get(key);
    return entry?.cache && isCacheFresh(entry)
      ? { key, value: entry.cache }
      : null;
  });
  const snapshot =
    keyedSnapshot?.key === key &&
    keyedSnapshot.value.accountGeneration === accountGeneration
      ? keyedSnapshot.value
      : null;
  const pendingCredits =
    snapshot === null &&
    keyedSnapshot?.key === key &&
    keyedSnapshot.value.identityGeneration === identityGeneration
      ? (keyedSnapshot.value.state?.balance?.credits ?? 0)
      : 0;
  const setSnapshot = useCallback(
    (value: Snapshot | null): void =>
      setKeyedSnapshot((previous) =>
        value === null
          ? null
          : previous?.key === key && previous.value === value
            ? previous
            : { key, value },
      ),
    [key],
  );
  const [refreshing, setRefreshing] = useState(false);
  const [refreshSignal, setRefreshSignal] = useState(0);

  const refresh = useCallback((): void => {
    invalidateAiCreditsUsageCache();
  }, []);

  useEffect(() => {
    if (!enabled) return undefined;
    const notify = (): void => setRefreshSignal((n) => n + 1);
    subscribers.add(notify);
    return (): void => {
      subscribers.delete(notify);
    };
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;
    const entry = entryFor(key);
    if (entry.cache && isCacheFresh(entry)) {
      setSnapshot(entry.cache);
      setRefreshing(false);
      return (): void => {
        cancelled = true;
      };
    }
    const previousState = entry.cache?.state ?? null;
    entry.cache = null;
    setRefreshing(true);
    if (!entry.pending) {
      const activeRequestVersion = requestVersion;
      const promise = readSnapshot(
        previousState,
        stableScope,
        activeRequestVersion,
      )
        .then((result) => {
          if (activeRequestVersion === requestVersion) {
            entry.cache = result;
            entry.cacheTimestamp = Date.now();
          }
          return result;
        })
        .finally(() => {
          if (entry.pending === promise) {
            entry.pending = null;
          }
        });
      entry.pending = promise;
    }
    const versionAtSubscribe = requestVersion;
    void entry.pending.then((value) => {
      if (!cancelled && requestVersion === versionAtSubscribe) {
        setSnapshot(value);
        setRefreshing(false);
      }
    });
    return (): void => {
      cancelled = true;
    };
  }, [enabled, key, stableScope, setSnapshot, refreshSignal]);

  if (!enabled) {
    return {
      state: null,
      routingMode: null,
      lastUpdatedAt: null,
      loading: false,
      refreshing: false,
      refresh,
      readVersion: null,
      pendingPositiveCredits: null,
    };
  }
  return {
    state: snapshot?.state ?? null,
    routingMode: snapshot?.routingMode ?? null,
    lastUpdatedAt: snapshot?.lastUpdatedAt ?? null,
    loading: snapshot === null,
    refreshing,
    refresh,
    readVersion: snapshot?.requestVersion ?? null,
    pendingPositiveCredits: pendingCredits > 0 ? pendingCredits : null,
  };
}
