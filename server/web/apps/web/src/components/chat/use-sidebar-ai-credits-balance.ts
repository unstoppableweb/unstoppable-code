'use client';

import { useCallback, useEffect, useSyncExternalStore } from 'react';
import {
  creditsBillingTargetKey,
  type CreditsBillingTarget,
} from '@canopy/protocol/billing';
import { backendApiUrl } from '@/lib/backend-api/base';
import { lazyWebSettingsClient } from '@/lib/canopy-client/lazy-web-settings-client';
import {
  createCreditPoolSubscription,
  USER_CREDIT_POOL_STREAM_PATH,
  type CreditPoolSubscription,
} from '@/lib/realtime/credit-pool-subscription';

export interface SidebarAiCreditsBalance {
  readonly balanceCredits: number | null;
  readonly balanceSettled: boolean;
  readonly rawCredits: number | null;
  readonly creditPriceUsd: number | null;
  readonly refresh: () => void;
  readonly refreshAfterTurn: () => void;
}

interface BalanceEntry {
  credits: number | null;
  rawCredits: number | null;
  creditPriceUsd: number | null;
  settled: boolean;
  readonly organizationId: string | undefined;
  readonly listeners: Set<() => void>;
  inFlight: boolean;
  queued: boolean;
  realtimeConsumers: number;
  subscription: CreditPoolSubscription | null;
  settlementTimers: ReturnType<typeof setTimeout>[];
  settlementQueued: boolean;
  settlementStream: ReturnType<typeof setTimeout> | null;
}

const SETTLEMENT_STREAM_MS = 30_000;

const balances = new Map<string, BalanceEntry>();
const noop = (): void => {};
const unknownBalance = (): null => null;
const unsettledBalance = (): boolean => false;
const unknownPrice = (): null => null;

function entryFor(
  key: string,
  organizationId: string | undefined,
): BalanceEntry {
  let entry = balances.get(key);
  if (!entry) {
    entry = {
      credits: null,
      rawCredits: null,
      creditPriceUsd: null,
      settled: false,
      organizationId,
      listeners: new Set(),
      inFlight: false,
      queued: false,
      realtimeConsumers: 0,
      subscription: null,
      settlementTimers: [],
      settlementQueued: false,
      settlementStream: null,
    };
    balances.set(key, entry);
  }
  return entry;
}

function retainStream(
  key: string,
  entry: BalanceEntry,
  accountKey: string,
): void {
  entry.realtimeConsumers += 1;
  if (entry.subscription !== null || typeof EventSource === 'undefined') return;
  entry.subscription = createCreditPoolSubscription({
    streamUrl: backendApiUrl(USER_CREDIT_POOL_STREAM_PATH),
    identityKey: accountKey,
    onSignal: () => refreshBalance(key),
    onReconnect: () => refreshBalance(key),
  });
}

function releaseStream(entry: BalanceEntry): void {
  entry.realtimeConsumers -= 1;
  if (entry.realtimeConsumers > 0) return;
  entry.subscription?.close();
  entry.subscription = null;
}

function releaseSettlementStream(entry: BalanceEntry): void {
  if (entry.settlementStream === null) return;
  clearTimeout(entry.settlementStream);
  entry.settlementStream = null;
  releaseStream(entry);
}

function notify(entry: BalanceEntry): void {
  entry.listeners.forEach((listener) => listener());
}

function readBalance(key: string, entry: BalanceEntry): void {
  if (balances.get(key) !== entry) return;
  if (entry.inFlight) {
    entry.queued = true;
    return;
  }
  entry.inFlight = true;
  void import('@canopy/ui-app/settings/organization/team-api')
    .then(({ getCreditsBalance }) =>
      getCreditsBalance(lazyWebSettingsClient, entry.organizationId),
    )
    .then(
      (summary) =>
        settle(summary.balanceCredits, summary.creditPriceUsd ?? null),
      () => settle(null, null),
    );

  function settle(credits: number | null, priceUsd: number | null): void {
    if (balances.get(key) !== entry) return;
    entry.inFlight = false;
    if (entry.queued) {
      entry.queued = false;
      readBalance(key, entry);
      return;
    }
    const finite = credits !== null && Number.isFinite(credits);
    entry.credits = finite && credits >= 0 ? credits : null;
    if (finite) {
      entry.rawCredits = credits;
      entry.creditPriceUsd =
        priceUsd !== null && Number.isFinite(priceUsd) && priceUsd > 0
          ? priceUsd
          : null;
    }
    entry.settled = true;
    notify(entry);
  }
}

function refreshBalance(key: string, organizationId?: string): void {
  const entry = entryFor(key, organizationId);
  entry.credits = null;
  notify(entry);
  readBalance(key, entry);
}

function refreshAfterTurn(
  key: string,
  organizationId: string | undefined,
  accountKey: string,
): void {
  const entry = entryFor(key, organizationId);
  if (organizationId === undefined) {
    if (entry.settlementStream === null) retainStream(key, entry, accountKey);
    else clearTimeout(entry.settlementStream);
    entry.settlementStream = setTimeout(() => {
      entry.settlementStream = null;
      releaseStream(entry);
    }, SETTLEMENT_STREAM_MS);
  }
  if (entry.settlementQueued) return;
  entry.settlementQueued = true;
  queueMicrotask(() => {
    if (balances.get(key) !== entry) return;
    entry.settlementQueued = false;
    entry.settlementTimers.forEach(clearTimeout);
    refreshBalance(key, organizationId);
    entry.settlementTimers = [1500, 4000].map((delay) =>
      setTimeout(() => {
        if (balances.get(key) !== entry) return;
        if (delay === 4000) entry.settlementTimers = [];
        refreshBalance(key, organizationId);
      }, delay),
    );
  });
}

export interface AiCreditsBalanceOptions {
  readonly eager?: boolean;
  readonly realtime?: boolean;
}

export function useSidebarAiCreditsBalance(
  target: CreditsBillingTarget | null,
  accountKey: string,
  { eager = false, realtime = false }: AiCreditsBalanceOptions = {},
): SidebarAiCreditsBalance {
  const organizationId =
    target?.kind === 'organization' ? target.organizationId : undefined;
  const key = target
    ? `${accountKey}|${creditsBillingTargetKey(target)}`
    : null;
  const subscribe = useCallback(
    (listener: () => void): (() => void) => {
      if (key === null) return noop;
      const current = entryFor(key, organizationId);
      current.listeners.add(listener);
      if (eager && current.credits === null && !current.inFlight) {
        readBalance(key, current);
      }
      return (): void => {
        current.listeners.delete(listener);
        if (current.listeners.size === 0 && balances.get(key) === current) {
          current.settlementTimers.forEach(clearTimeout);
          releaseSettlementStream(current);
          balances.delete(key);
        }
      };
    },
    [key, organizationId, eager],
  );
  const listen = realtime && key !== null && organizationId === undefined;
  useEffect(() => {
    if (!listen || key === null) return undefined;
    const current = entryFor(key, undefined);
    retainStream(key, current, accountKey);
    return (): void => queueMicrotask(() => releaseStream(current));
  }, [listen, key, accountKey]);
  const balanceCredits = useSyncExternalStore(
    subscribe,
    () => (key === null ? null : (balances.get(key)?.credits ?? null)),
    unknownBalance,
  );
  const balanceSettled = useSyncExternalStore(
    subscribe,
    () => (key === null ? false : (balances.get(key)?.settled ?? false)),
    unsettledBalance,
  );
  const rawCredits = useSyncExternalStore(
    subscribe,
    () => (key === null ? null : (balances.get(key)?.rawCredits ?? null)),
    unknownBalance,
  );
  const creditPriceUsd = useSyncExternalStore(
    subscribe,
    () => (key === null ? null : (balances.get(key)?.creditPriceUsd ?? null)),
    unknownPrice,
  );
  const refresh = useCallback((): void => {
    if (key !== null) refreshBalance(key, organizationId);
  }, [key, organizationId]);
  const reconcile = useCallback((): void => {
    if (key !== null) refreshAfterTurn(key, organizationId, accountKey);
  }, [key, organizationId, accountKey]);
  return {
    balanceCredits,
    balanceSettled,
    rawCredits,
    creditPriceUsd,
    refresh,
    refreshAfterTurn: reconcile,
  };
}
