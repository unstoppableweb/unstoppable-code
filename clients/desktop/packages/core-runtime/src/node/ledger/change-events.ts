import type { LedgerContainer } from '@canopy/protocol/canopy-core';

export interface LedgerEntryChange {
  readonly container: LedgerContainer;
  readonly ledgerId: string;
  readonly entryId: string;
  readonly revision: number;
  readonly titleResolved?: true;
}

export type LedgerEntryChangeListener = (change: LedgerEntryChange) => void;

const listeners = new Set<LedgerEntryChangeListener>();
let withheld = 0;

export function onLedgerEntryChanged(
  listener: LedgerEntryChangeListener,
): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

export function notifyLedgerEntryChanged(change: LedgerEntryChange): void {
  if (withheld > 0) return;
  listeners.forEach((listener): void => {
    try {
      listener(change);
    } catch {}
  });
}

export type LedgerSyncChange =
  | {
      readonly kind: 'scope';
      readonly container: LedgerContainer;
      readonly ledgerId: string;
    }
  | { readonly kind: 'all' }
  | { readonly kind: 'accounts_rebound' };

export type LedgerSyncChangeListener = (change: LedgerSyncChange) => void;

const syncListeners = new Set<LedgerSyncChangeListener>();

export function onLedgerSyncChanged(
  listener: LedgerSyncChangeListener,
): () => void {
  syncListeners.add(listener);
  return (): void => {
    syncListeners.delete(listener);
  };
}

export function notifyLedgerSyncChanged(change: LedgerSyncChange): void {
  syncListeners.forEach((listener): void => {
    try {
      listener(change);
    } catch {}
  });
}

export async function withLedgerChangesWithheldForE2e<Result>(
  commit: () => Promise<Result>,
): Promise<Result> {
  withheld += 1;
  try {
    return await commit();
  } finally {
    withheld -= 1;
  }
}
