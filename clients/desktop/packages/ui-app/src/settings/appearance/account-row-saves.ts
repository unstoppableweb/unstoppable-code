import { useSyncExternalStore } from 'react';
import { ACCOUNT_CHANGED_SERVER_CODE } from '@canopy/protocol/settings/account-precondition';
import { settingsErrorFacts } from '../errors';

/**
 * Account → Appearance saves (CAN-9860), kept for the tab rather than for one
 * mount, so leaving the page and coming back joins the saves still running.
 * Each row's saves go out one after another and its load reads after them.
 * Every save carries the account its row was loaded for: one loaded for an
 * account the tab no longer shows is never sent, a refusal from the server
 * is never retried, and either way the rows load again for the signed-in
 * account.
 */
export type AccountRowKey = 'chatDetail' | 'sendWhileRunning';

export const ACCOUNT_CHANGED_COPY =
  "Couldn't save this choice because you switched accounts.";

interface RowQueue {
  tail: Promise<void>;
  generation: number;
}

const queues: Record<AccountRowKey, RowQueue> = {
  chatDetail: { tail: Promise.resolve(), generation: 0 },
  sendWhileRunning: { tail: Promise.resolve(), generation: 0 },
};

// The account the rows last loaded for; `null` from a refusal until a load
// answers, since the account now signed in is not known yet.
let currentAccount: string | null = null;
let reloadVersion = 0;
const listeners = new Set<() => void>();

function requestReload(): void {
  reloadVersion += 1;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

function getReloadVersion(): number {
  return reloadVersion;
}

/** Changes whenever the rows must load again for the signed-in account. */
export function useAccountRowsReload(): number {
  return useSyncExternalStore(subscribe, getReloadVersion, getReloadVersion);
}

/**
 * Reads a row after every save already queued for it. Answers `null` when a
 * reload was requested meanwhile: the result may belong to the account the
 * tab just left, and the newer load replaces it.
 */
export async function loadAccountRow<T extends { readonly account: string }>(
  key: AccountRowKey,
  read: () => Promise<T>,
): Promise<T | null> {
  const version = reloadVersion;
  await queues[key].tail;
  const loaded = await read();
  if (version !== reloadVersion) return null;
  currentAccount = loaded.account;
  return loaded;
}

export interface AccountRowSave<T> {
  readonly key: AccountRowKey;
  /** The account the row was loaded for. */
  readonly account: string;
  readonly write: () => Promise<T>;
  /** The save landed and its account is still the one shown. */
  readonly onSaved: (saved: T) => void;
  /** The newest pick failed; never called for a refusal. */
  readonly onFailed: (caught: unknown) => void;
  /** The newest pick was refused for another account. */
  readonly onRefused: () => void;
  /** The newest pick is over, whatever happened. */
  readonly onSettled: () => void;
}

function refusedForAccount(caught: unknown): boolean {
  const facts = settingsErrorFacts(caught);
  return (
    facts.status === 409 && facts.serverCode === ACCOUNT_CHANGED_SERVER_CODE
  );
}

/** Queues a row's save behind the ones already queued in this tab. */
export function queueAccountRowSave<T>(save: AccountRowSave<T>): void {
  const queue = queues[save.key];
  const generation = ++queue.generation;
  const newest = (): boolean => generation === queue.generation;
  const run = async (): Promise<void> => {
    try {
      if (save.account !== currentAccount) {
        // A refusal already asked for the reload when the account is unknown.
        if (currentAccount !== null) requestReload();
        if (newest()) save.onRefused();
        return;
      }
      const saved = await save.write();
      if (save.account === currentAccount) save.onSaved(saved);
    } catch (caught: unknown) {
      if (refusedForAccount(caught)) {
        if (currentAccount === save.account) {
          currentAccount = null;
          requestReload();
        }
        if (newest()) save.onRefused();
      } else if (newest()) save.onFailed(caught);
    } finally {
      if (newest()) save.onSettled();
    }
  };
  queue.tail = queue.tail.then(run, run);
}
