'use client';

import { useCallback, useSyncExternalStore } from 'react';
import {
  OTHER_BILLING_SOURCE_READY,
  otherBillingSourceReadyOf,
  readSendFunding,
  type SendFundingRead,
} from '@/lib/cloud-client/send-funding';

export interface OtherBillingSourceReady {
  readonly ready: boolean;
  readonly funding: SendFundingRead | null;
  readonly refresh: () => void;
}

interface ReadyEntry {
  ready: boolean | null;
  funding: SendFundingRead | null;
  inFlight: boolean;
  queued: boolean;
  readonly listeners: Set<() => void>;
}

const entries = new Map<string, ReadyEntry>();
const noop = (): void => {};
const fallback = (): boolean => OTHER_BILLING_SOURCE_READY;
const noFunding = (): SendFundingRead | null => null;

function fundingSignature(funding: SendFundingRead | null): string {
  if (funding === null) return '';
  const own = funding.ownKeyCompute;
  return [
    funding.funded,
    funding.canPurchase,
    funding.organizationId ?? '',
    own === undefined
      ? ''
      : [
          own.available,
          own.limitReached,
          own.resetsAt,
          own.connected.anthropic,
          own.connected.openai,
          own.connected.gateway,
        ].join(','),
  ].join('|');
}

function entryFor(key: string): ReadyEntry {
  let entry = entries.get(key);
  if (!entry) {
    entry = {
      ready: null,
      funding: null,
      inFlight: false,
      queued: false,
      listeners: new Set(),
    };
    entries.set(key, entry);
  }
  return entry;
}

function read(key: string, entry: ReadyEntry): void {
  if (entries.get(key) !== entry) return;
  if (entry.inFlight) {
    entry.queued = true;
    return;
  }
  entry.inFlight = true;
  void readSendFunding().then((funding) => {
    if (entries.get(key) !== entry) return;
    entry.inFlight = false;
    if (entry.queued) {
      entry.queued = false;
      read(key, entry);
      return;
    }
    if (funding === null) return;
    const ready = otherBillingSourceReadyOf(funding);
    if (
      ready === entry.ready &&
      fundingSignature(funding) === fundingSignature(entry.funding)
    )
      return;
    entry.ready = ready;
    entry.funding = funding;
    entry.listeners.forEach((listener) => listener());
  });
}

export function useOtherBillingSourceReady(
  accountKey: string | null,
): OtherBillingSourceReady {
  const subscribe = useCallback(
    (listener: () => void): (() => void) => {
      if (accountKey === null) return noop;
      const entry = entryFor(accountKey);
      entry.listeners.add(listener);
      if (entry.ready === null && !entry.inFlight) read(accountKey, entry);
      return (): void => {
        entry.listeners.delete(listener);
        if (entry.listeners.size === 0 && entries.get(accountKey) === entry)
          entries.delete(accountKey);
      };
    },
    [accountKey],
  );
  const ready = useSyncExternalStore(
    subscribe,
    () =>
      accountKey === null
        ? OTHER_BILLING_SOURCE_READY
        : (entries.get(accountKey)?.ready ?? OTHER_BILLING_SOURCE_READY),
    fallback,
  );
  const funding = useSyncExternalStore(
    subscribe,
    () =>
      accountKey === null ? null : (entries.get(accountKey)?.funding ?? null),
    noFunding,
  );
  const refresh = useCallback((): void => {
    if (accountKey === null) return;
    const entry = entries.get(accountKey);
    if (entry !== undefined) read(accountKey, entry);
  }, [accountKey]);
  return { ready, funding, refresh };
}
