import { useSyncExternalStore } from 'react';
import { ACCOUNT_CHANGED_SERVER_CODE } from '@canopy/protocol/settings/account-precondition';
import { settingsErrorFacts } from '../errors';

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

export function useAccountRowsReload(): number {
  return useSyncExternalStore(subscribe, getReloadVersion, getReloadVersion);
}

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
  readonly account: string;
  readonly write: () => Promise<T>;
  readonly onSaved: (saved: T) => void;
  readonly onFailed: (caught: unknown) => void;
  readonly onRefused: () => void;
  readonly onSettled: () => void;
}

function refusedForAccount(caught: unknown): boolean {
  const facts = settingsErrorFacts(caught);
  return (
    facts.status === 409 && facts.serverCode === ACCOUNT_CHANGED_SERVER_CODE
  );
}

export function queueAccountRowSave<T>(save: AccountRowSave<T>): void {
  const queue = queues[save.key];
  const generation = ++queue.generation;
  const newest = (): boolean => generation === queue.generation;
  const run = async (): Promise<void> => {
    try {
      if (save.account !== currentAccount) {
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
