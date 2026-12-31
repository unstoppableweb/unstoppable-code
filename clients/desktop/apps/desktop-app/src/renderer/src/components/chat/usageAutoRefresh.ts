import { useEffect, useRef } from 'react';
import type {
  AgentAuditEntry,
  AgentProviderType,
} from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { isEgressGuardedBuild } from '@/lib/local-only-build';
import { useObservabilityStore } from '@/stores/observabilityStore';

export const AUTO_REFRESH_MIN_INTERVAL_MS = 30_000;
const AUTO_REFRESH_TICK_MS = 5 * 60_000;
const TURN_END_DELAY_MS = 4_000;

const CHAT_EVENT_TYPES: ReadonlySet<AgentAuditEntry['eventType']> = new Set([
  'worktree_chat',
  'standalone_chat',
  'app_advisor',
]);

const lastRequestedAt = new Map<AgentProviderType, number>();
const lastCompletedAt = new Map<AgentProviderType, number>();
const watched = new Map<AgentProviderType, number>();
const turnTimers = new Map<AgentProviderType, number>();
const pendingTurns = new Map<AgentProviderType, number>();
let stopListening: (() => void) | null = null;

export function requestProviderUsageRefresh(
  provider: AgentProviderType,
): boolean {
  const now = Date.now();
  const last = lastRefreshAt(provider);
  if (last !== undefined && now - last < AUTO_REFRESH_MIN_INTERVAL_MS) {
    return false;
  }
  lastRequestedAt.set(provider, now);
  void useObservabilityStore
    .getState()
    .refreshProviderUsageDetails(provider)
    .then((usage): void => {
      lastCompletedAt.set(provider, Date.now());
      const turnEndedAt = pendingTurns.get(provider);
      if (turnEndedAt === undefined) return;
      const summary = usage.providers.find(
        (entry) => entry.provider === provider,
      );
      const updatedAt = Date.parse(summary?.lastUpdatedAt ?? '');
      const cachedBeforeTurn =
        summary?.authState === 'authenticated' &&
        summary.error === undefined &&
        summary.errorInfo === undefined &&
        Number.isFinite(updatedAt) &&
        updatedAt <= turnEndedAt;
      if (!cachedBeforeTurn) {
        pendingTurns.delete(provider);
        const timer = turnTimers.get(provider);
        if (timer !== undefined) window.clearTimeout(timer);
        turnTimers.delete(provider);
      } else if (watched.has(provider)) {
        scheduleAfterTurn(provider, turnEndedAt);
      }
    })
    .catch(reportClientAppError);
  return true;
}

function refreshWatched(): void {
  for (const provider of watched.keys()) {
    requestProviderUsageRefresh(provider);
  }
}

function windowIsActive(): boolean {
  return document.visibilityState === 'visible' && document.hasFocus();
}

function lastRefreshAt(provider: AgentProviderType): number | undefined {
  const requested = lastRequestedAt.get(provider);
  const completed = lastCompletedAt.get(provider);
  if (requested === undefined) return completed;
  return Math.max(requested, completed ?? requested);
}

function scheduleAfterTurn(
  provider: AgentProviderType,
  turnEndedAt = Date.now(),
): void {
  pendingTurns.set(provider, turnEndedAt);
  const pending = turnTimers.get(provider);
  if (pending !== undefined) window.clearTimeout(pending);
  const last = lastRefreshAt(provider);
  const floorLeft =
    last === undefined ? 0 : last + AUTO_REFRESH_MIN_INTERVAL_MS - Date.now();
  turnTimers.set(
    provider,
    window.setTimeout(
      () => {
        turnTimers.delete(provider);
        if (!watched.has(provider)) return;
        if (!requestProviderUsageRefresh(provider)) {
          scheduleAfterTurn(provider, turnEndedAt);
        }
      },
      Math.max(TURN_END_DELAY_MS, floorLeft),
    ),
  );
}

function startListening(): () => void {
  const finished = new Set(
    useObservabilityStore
      .getState()
      .recentEntries.filter((entry) => entry.completedAt !== undefined)
      .map((entry) => entry.id),
  );
  const unsubscribeEntries = useObservabilityStore.subscribe(
    (state, previous) => {
      if (state.recentEntries === previous.recentEntries) return;
      for (const entry of state.recentEntries) {
        if (entry.completedAt === undefined || finished.has(entry.id)) {
          continue;
        }
        finished.add(entry.id);
        if (
          CHAT_EVENT_TYPES.has(entry.eventType) &&
          watched.has(entry.provider)
        ) {
          scheduleAfterTurn(entry.provider);
        }
      }
    },
  );

  const onFocus = (): void => refreshWatched();
  const onVisibility = (): void => {
    if (document.visibilityState === 'visible') refreshWatched();
  };
  window.addEventListener('focus', onFocus);
  document.addEventListener('visibilitychange', onVisibility);
  const tick = window.setInterval(() => {
    if (windowIsActive()) refreshWatched();
  }, AUTO_REFRESH_TICK_MS);

  return (): void => {
    unsubscribeEntries();
    window.removeEventListener('focus', onFocus);
    document.removeEventListener('visibilitychange', onVisibility);
    window.clearInterval(tick);
    for (const timer of turnTimers.values()) window.clearTimeout(timer);
    turnTimers.clear();
    pendingTurns.clear();
  };
}

export function useProviderUsageAutoRefresh(
  provider: AgentProviderType | undefined,
  turnActive = false,
): void {
  const watchedProvider = isEgressGuardedBuild() ? undefined : provider;
  const wasActive = useRef(turnActive);
  useEffect(() => {
    const ended = wasActive.current && !turnActive;
    wasActive.current = turnActive;
    if (ended && watchedProvider !== undefined)
      scheduleAfterTurn(watchedProvider);
  }, [watchedProvider, turnActive]);
  useEffect(() => {
    const provider = watchedProvider;
    if (provider === undefined) return undefined;
    watched.set(provider, (watched.get(provider) ?? 0) + 1);
    stopListening ??= startListening();
    return (): void => {
      const count = (watched.get(provider) ?? 1) - 1;
      if (count > 0) watched.set(provider, count);
      else {
        watched.delete(provider);
        pendingTurns.delete(provider);
        const timer = turnTimers.get(provider);
        if (timer !== undefined) window.clearTimeout(timer);
        turnTimers.delete(provider);
      }
      if (watched.size === 0) {
        stopListening?.();
        stopListening = null;
      }
    };
  }, [watchedProvider]);
}
