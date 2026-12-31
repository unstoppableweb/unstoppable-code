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

/**
 * Full AI Credits usage snapshot shared by the sidebar alert coloring and the
 * Usage page AI Credits tile. Unlike {@link useAiCreditsAvailability} (which
 * returns only a boolean eligibility), this exposes the whole cloud state, the
 * persisted routing-mode preference, and a manual refresh so the tile can render
 * balance/subscription details and a refresh control.
 */
export interface AiCreditsUsage {
  /** Full cloud AI Credits state, or null until the first read resolves. */
  state: CanopyCloudAiCreditsState | null;
  /** Persisted fallback-routing mode (default `'off'`), or null until loaded. */
  routingMode: AiCreditsRoutingMode | null;
  /** Epoch ms of the last successful state read, or null before the first read. */
  lastUpdatedAt: number | null;
  /** True until the first read resolves. */
  loading: boolean;
  /** True while a manual (or invalidation-triggered) re-read is in flight. */
  refreshing: boolean;
  /** Force a fresh read of both the cloud state and the routing preference. */
  refresh: () => void;
  /**
   * The {@link currentAiCreditsUsageRequestVersion} the shown snapshot's read
   * started at, or null with no snapshot. A value at or above a version taken
   * right after an invalidation proves the snapshot came from a read that
   * started after it, which neither `loading` nor `refreshing` can: both can
   * be false before the new read has even begun.
   */
  readVersion: number | null;
  /** Prior positive balance hidden by a pending same-account refresh. */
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

/**
 * Module-level cache + in-flight dedupe, mirroring
 * {@link useAiCreditsAvailability}. A single credits read is shared across every
 * component that calls the hook, so mounting both the sidebar and the Usage tile
 * does not fan out redundant IPC calls.
 */
interface ScopeEntry {
  cache: Snapshot | null;
  cacheTimestamp: number;
  pending: Promise<Snapshot> | null;
}

/**
 * Keyed by owner scope (CAN-3463): the balance endpoint reports only the
 * owner's organization pool, so the snapshot for one context must never be
 * shown for another. The default scope follows the navigation context.
 */
const entries = new Map<string, ScopeEntry>();
let requestVersion = 0;
let accountGeneration = 0;
let identityGeneration = 0;

/**
 * The current read version. Each invalidation advances it, so a read stamped
 * with this value or later started after every invalidation before the call.
 */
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

/**
 * Mounted hook consumers that want to re-read when the cache is invalidated, so
 * a continuously-mounted consumer (e.g. the sidebar) reflects changes without
 * waiting for the TTL to lapse.
 */
const subscribers = new Set<() => void>();

/** TTL for the cached snapshot; defense-in-depth beyond explicit invalidation. */
const CACHE_TTL_MS = 60_000;

function isCacheFresh(entry: ScopeEntry | undefined): boolean {
  return (
    entry !== undefined &&
    entry.cache !== null &&
    Date.now() - entry.cacheTimestamp < CACHE_TTL_MS
  );
}

/**
 * Expire the cached snapshot and re-read AI Credits. The stale value remains
 * available only to preserve a known balance for a failed same-account refresh;
 * mounted consumers re-fetch immediately and unmounted ones on their next mount.
 */
export function invalidateAiCreditsUsageCache(): void {
  requestVersion += 1;
  entries.forEach((entry) => {
    entry.cacheTimestamp = 0;
    entry.pending = null;
  });
  subscribers.forEach((notify) => notify());
}

/**
 * Re-read AI Credits unless a read is already in flight. Mounted consumers keep
 * their current snapshot while the read runs, so callers can refresh without
 * blanking the tile. An in-flight read is already fresh, so it is reused rather
 * than superseded.
 */
export function refreshAiCreditsUsage(): void {
  const navigationKey = aiCreditsScopeKey(undefined, readNavigationScopeKey());
  const key =
    navigationKey === 'nav|personal' ? 'wallet|personal' : navigationKey;
  if (entries.get(key)?.pending) {
    return;
  }
  invalidateAiCreditsUsageCache();
}

/**
 * When a charged turn's balance re-reads run, after the turn ends. The proxy
 * debits after the stream completes, so the first read can predate the
 * charge; two short delayed reads catch the settled balance without a steady
 * poll, as the routing banner does.
 */
export const AI_CREDITS_SETTLEMENT_REFRESH_DELAYS_MS: readonly number[] = [
  0, 1_500, 4_000,
];

let settlementTimers: ReturnType<typeof setTimeout>[] = [];

/**
 * Re-read every mounted AI Credits balance after a turn that AI Credits paid
 * for. Calls within the window coalesce into one schedule, so several
 * composers on the same chat, or a duplicate completion, do not multiply the
 * reads. Never deducts an estimate locally: each read is the server's figure.
 */
export function refreshAiCreditsAfterChargedTurn(): void {
  settlementTimers.forEach(clearTimeout);
  settlementTimers = AI_CREDITS_SETTLEMENT_REFRESH_DELAYS_MS.map((delay) =>
    setTimeout(invalidateAiCreditsUsageCache, delay),
  );
}

// Drop the displayed snapshot and cache on account events. A separate identity
// marker lets the Settings-close check keep a prior positive balance while a
// same-account read is pending, without retaining it across a possible switch.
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
          // A failed read is an unknown mode, not `off`: main treats an
          // unreadable mode as inconclusive (CAN-7062), so the composer keeps
          // its loading-state lock instead of promising a refusal.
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
  /** The host has resolved this work's funding owner as Personal. */
  readonly personalWallet?: boolean;
  /**
   * False skips every read, so a surface that shows the balance only for some
   * chats can call the hook unconditionally. Defaults to true.
   */
  readonly enabled?: boolean;
}

export function useAiCreditsUsage(
  scope?: AiCreditsScopeRequest,
  { enabled = true, personalWallet = false }: AiCreditsUsageOptions = {},
): AiCreditsUsage {
  const { scope: stableScope, key: scopeKey } = useStableAiCreditsScope(scope);
  // A confirmed Personal chat and the Personal navigation tiles read the
  // same wallet. Keep the real request scope for main's ownership resolution.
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
  // A snapshot read for another scope is never shown for this one.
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
      // The held snapshot when it is already this one, so re-reading a cached
      // value on mount does not render the consumer again.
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
  // Bumped to force the fetch effect to re-run while this consumer is mounted.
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
      // Defensive symmetry: `refreshing` is only ever set true on the fetch path
      // below, but clearing it here keeps the invariant explicit if that changes.
      setRefreshing(false);
      return (): void => {
        cancelled = true;
      };
    }
    // Keep the last rendered/cache state long enough to retain a known balance
    // when this same account's refresh returns a transient error. Account
    // identity must match before any balance is carried forward.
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
    // Guard the resolve against both unmount and a newer invalidation/refresh:
    // if `requestVersion` moved while this fetch was in flight, a fresher read
    // is already running, so a stale snapshot must not overwrite it.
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
