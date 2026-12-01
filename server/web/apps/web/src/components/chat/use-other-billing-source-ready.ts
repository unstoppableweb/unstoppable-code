'use client';

import { useCallback, useSyncExternalStore } from 'react';
import {
  OTHER_BILLING_SOURCE_READY,
  otherBillingSourceReadyOf,
  readSendFunding,
  type SendFundingRead,
} from '@/lib/cloud-client/send-funding';

export interface OtherBillingSourceReady {
  /**
   * The account's own key or gateway can carry a send at 0 credits.
   * `OTHER_BILLING_SOURCE_READY` until the first read answers.
   */
  readonly ready: boolean;
  /**
   * The last Personal funding read that answered, or `null` before one has.
   * Billing readiness reads this, never `ready`, because `ready` answers
   * `false` before any read lands.
   */
  readonly funding: SendFundingRead | null;
  /** Read again. The last answer stays until the new one lands. */
  readonly refresh: () => void;
}

interface ReadyEntry {
  /** `null` until a read answers; a failed read keeps the last answer. */
  ready: boolean | null;
  /** The read behind `ready`; replaced only when what it says changes. */
  funding: SendFundingRead | null;
  inFlight: boolean;
  queued: boolean;
  readonly listeners: Set<() => void>;
}

// One Personal funding read per account key, shared by every sidebar reader.
// An entry ends with its last reader, so a sign-out or a new auth generation
// never inherits the last account's answer.
const entries = new Map<string, ReadyEntry>();
const noop = (): void => {};
const fallback = (): boolean => OTHER_BILLING_SOURCE_READY;
const noFunding = (): SendFundingRead | null => null;

/** What a read says, so an identical answer wakes no reader. */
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
  // Unscoped: the Personal owner, the only one the allowance can pay for.
  void readSendFunding().then((funding) => {
    if (entries.get(key) !== entry) return;
    entry.inFlight = false;
    // A refresh during the request makes its answer obsolete.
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

/**
 * Whether a billing source other than AI Credits can carry the signed-in
 * person's work, from the send-funding read (`/cloud/credits/recovery`):
 * a connected own key or gateway with the own-key compute allowance
 * available. Read once per `accountKey` when first used and again on
 * `refresh`; `null` reads nothing and answers `OTHER_BILLING_SOURCE_READY`.
 */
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
  // Only an entry with a reader is refreshed: creating one here would
  // outlive its readers and hand a later account the old answer.
  const refresh = useCallback((): void => {
    if (accountKey === null) return;
    const entry = entries.get(accountKey);
    if (entry !== undefined) read(accountKey, entry);
  }, [accountKey]);
  return { ready, funding, refresh };
}
