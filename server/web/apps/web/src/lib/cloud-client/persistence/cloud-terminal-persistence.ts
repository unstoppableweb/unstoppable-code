import { boundCloudTerminalScrollback } from '../terminal/cloud-terminal-scrollback';
import type { DurablePtyResume } from '@canopy/app-state/core-cowork';
import {
  type PersistedTerminalEntry,
  type WorktreeTerminalLayoutState,
} from '@canopy/protocol/terminal';

export interface CloudTerminalRecord extends PersistedTerminalEntry {
  accountKey: string;
  worktreeId: string;
  chatId: string;
  terminalId: string;
  seq: number;
  live: boolean;
  /**
   * A live web core terminal (CAN-6094): a reload reattaches to it, with its
   * shell integration armed once it had drawn a prompt.
   */
  durable?: DurablePtyResume & { readonly armed?: boolean };
  updatedAt: number;
}
export interface CloudTerminalWorktreeRecord {
  accountKey: string;
  projectId: string;
  worktreeId: string;
  layout: WorktreeTerminalLayoutState;
  updatedAt: number;
}
export interface CloudTerminalPersistence {
  getWorktreeState(
    accountKey: string,
    worktreeId: string,
  ): Promise<CloudTerminalWorktreeRecord | null>;
  putWorktreeState(record: CloudTerminalWorktreeRecord): Promise<void>;
  listTerminals(
    accountKey: string,
    worktreeId: string,
  ): Promise<CloudTerminalRecord[]>;
  putTerminal(record: CloudTerminalRecord): Promise<void>;
  deleteTerminal(
    accountKey: string,
    worktreeId: string,
    terminalId: string,
  ): Promise<void>;
  clearWorktree(accountKey: string, worktreeId: string): Promise<void>;
  projectWorktreeIds(accountKey: string, projectId: string): Promise<string[]>;
  revokeAccount(accountKey: string): Promise<void>;
  close(): void;
}
const STORES = ['worktreeState', 'terminals'] as const;
const PURGE_OPEN_TIMEOUT_MS = 2000;
const key = (...parts: string[]): string => JSON.stringify(parts);
function requestValue<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error('Terminal history request failed'));
  });
}
function done(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = transaction.onabort = () =>
      reject(
        transaction.error ?? new Error('Terminal history transaction failed'),
      );
  });
}

/** Account-scoped history only. Credentials never enter this store. */
export function createCloudTerminalPersistence(
  options: {
    indexedDB?: IDBFactory;
    dbName?: string;
    /** How long an open may take before history falls back to memory. */
    openTimeoutMs?: number;
  } = {},
): CloudTerminalPersistence {
  const factory =
    'indexedDB' in options ? options.indexedDB : globalThis.indexedDB;
  const dbName = options.dbName ?? 'canopy-cloud-terminal';
  const openTimeoutMs = options.openTimeoutMs ?? PURGE_OPEN_TIMEOUT_MS;
  const terminals = new Map<string, CloudTerminalRecord>();
  const layouts = new Map<string, CloudTerminalWorktreeRecord>();
  const revoked = new Set<string>();
  const deletedTerminals = new Set<string>();
  const deletionKey = (
    account: string,
    worktree: string,
    terminal: string,
  ): string => `${dbName}:deleted:${key(account, worktree, terminal)}`;
  const deletionStatus = (
    account: string,
    worktree: string,
    terminal: string,
  ): 'deleted' | 'present' | 'unavailable' => {
    const id = deletionKey(account, worktree, terminal);
    if (deletedTerminals.has(id)) return 'deleted';
    if (!factory) return 'present';
    try {
      return globalThis.localStorage?.getItem(id) === '1'
        ? 'deleted'
        : 'present';
    } catch {
      // Do not hydrate disk history when its deletion journal cannot be read.
      return 'unavailable';
    }
  };
  const deleteTerminal = async (
    account: string,
    worktree: string,
    terminal: string,
  ): Promise<void> => {
    const id = deletionKey(account, worktree, terminal);
    deletedTerminals.add(id);
    terminals.delete(key(account, worktree, terminal));
    try {
      // Write only identifiers, synchronously, before an IDB operation can fail
      // or navigation can dispose this instance. Each terminal has its own key.
      if (factory) globalThis.localStorage?.setItem(id, '1');
    } catch {
      // Still attempt the durable erase when localStorage is unavailable/full.
    }
    await erase(account, worktree, terminal);
    try {
      globalThis.localStorage?.removeItem(id);
    } catch {
      // A leftover tombstone is safe and will retry on the next hydration.
    }
  };
  const generations = new Map<string, number>();
  const generation = (account: string, worktree: string): number =>
    generations.get(key(account, worktree)) ?? 0;
  let handle: IDBDatabase | null = null;
  let opening: Promise<IDBDatabase | null> | undefined;
  let closed = false;
  let degraded = false;
  const open = (forPurge = false): Promise<IDBDatabase | null> => {
    if (!factory || (!forPurge && (closed || degraded)))
      return Promise.resolve(null);
    if (!forPurge && opening) return opening;
    const pending = new Promise<IDBDatabase | null>((resolve) => {
      let settled = false;
      const finish = (db: IDBDatabase | null): void => {
        if (settled) {
          db?.close();
          return;
        }
        settled = true;
        clearTimeout(timer);
        if (forPurge) {
          resolve(db);
          return;
        }
        if (closed) db?.close();
        handle = closed ? null : db;
        if (!handle) degraded = true;
        resolve(handle);
      };
      const timer = setTimeout(() => finish(null), openTimeoutMs);
      try {
        const request = factory.open(dbName, 1);
        request.onupgradeneeded = () => {
          for (const name of STORES) {
            const store = request.result.createObjectStore(name, {
              keyPath:
                name === 'terminals'
                  ? ['accountKey', 'worktreeId', 'terminalId']
                  : ['accountKey', 'worktreeId'],
            });
            store.createIndex('byAccount', 'accountKey');
            store.createIndex('byWorktree', ['accountKey', 'worktreeId']);
          }
        };
        request.onsuccess = () => {
          request.result.onversionchange = () => {
            request.result.close();
            if (handle === request.result) {
              degraded = true;
              handle = null;
            }
          };
          finish(request.result);
        };
        request.onerror = request.onblocked = () => finish(null);
      } catch {
        finish(null);
      }
    });
    if (!forPurge) opening = pending;
    return pending;
  };
  const degrade = (): void => {
    handle?.close();
    handle = null;
    degraded = true;
  };
  const write = async (
    store: (typeof STORES)[number],
    account: string,
    worktree: string,
    action: (store: IDBObjectStore) => void,
  ): Promise<void> => {
    const epoch = generation(account, worktree);
    const db = handle ?? (await open());
    if (
      !db ||
      revoked.has(account) ||
      closed ||
      generation(account, worktree) !== epoch
    )
      return;
    try {
      const transaction = db.transaction(store, 'readwrite');
      const completion = done(transaction);
      action(transaction.objectStore(store));
      // Begin committing while the page lifecycle callback is still active;
      // waiting for automatic commit can lose its final write on navigation.
      transaction.commit();
      await completion;
    } catch {
      degrade();
    }
  };
  const eraseMemory = (account: string, worktree?: string): void => {
    for (const map of [terminals, layouts]) {
      for (const [id, value] of map) {
        if (
          value.accountKey === account &&
          (worktree === undefined || value.worktreeId === worktree)
        )
          map.delete(id);
      }
    }
  };
  const erase = async (
    account: string,
    worktree?: string,
    terminalId?: string,
  ): Promise<void> => {
    const shared = handle;
    const db = shared ?? (await open(true));
    if (!db) {
      // Memory fallback has nothing on disk. A failed IDB open cannot prove a purge.
      if (factory) throw new Error('Unable to erase terminal history');
      return;
    }
    try {
      const transaction = db.transaction(
        terminalId === undefined ? [...STORES] : ['terminals'],
        'readwrite',
      );
      const completion = done(transaction);
      if (terminalId !== undefined && worktree !== undefined) {
        transaction
          .objectStore('terminals')
          .delete([account, worktree, terminalId]);
      } else
        for (const name of STORES) {
          const request = transaction
            .objectStore(name)
            .index(worktree === undefined ? 'byAccount' : 'byWorktree')
            .openCursor(worktree === undefined ? account : [account, worktree]);
          request.onsuccess = () => {
            const cursor = request.result;
            if (cursor) {
              cursor.delete();
              cursor.continue();
            }
          };
        }
      await completion;
    } finally {
      if (db !== shared) db.close();
    }
  };
  return {
    async projectWorktreeIds(accountKey, projectId) {
      const ids = new Set<string>();
      for (const value of terminals.values())
        if (
          value.accountKey === accountKey &&
          value.session.projectId === projectId
        )
          ids.add(value.worktreeId);
      for (const value of layouts.values())
        if (value.accountKey === accountKey && value.projectId === projectId)
          ids.add(value.worktreeId);
      const shared = handle;
      const db = shared ?? (await open(true));
      if (!db && factory) throw new Error('Unable to erase terminal history');
      if (db) {
        try {
          const tx = db.transaction([...STORES], 'readonly');
          const completion = done(tx);
          const [savedTerminals, savedLayouts] = await Promise.all([
            requestValue<CloudTerminalRecord[]>(
              tx.objectStore('terminals').index('byAccount').getAll(accountKey),
            ),
            requestValue<CloudTerminalWorktreeRecord[]>(
              tx
                .objectStore('worktreeState')
                .index('byAccount')
                .getAll(accountKey),
            ),
          ]);
          await completion;
          for (const value of savedTerminals)
            if (value.session.projectId === projectId)
              ids.add(value.worktreeId);
          for (const value of savedLayouts)
            if (value.projectId === projectId) ids.add(value.worktreeId);
        } finally {
          if (db !== shared) db.close();
        }
      }
      return [...ids];
    },
    async getWorktreeState(accountKey, worktreeId) {
      if (revoked.has(accountKey) || closed) return null;
      const id = key(accountKey, worktreeId);
      const epoch = generation(accountKey, worktreeId);
      const db = handle ?? (await open());
      if (generation(accountKey, worktreeId) !== epoch) return null;
      if (db) {
        try {
          const transaction = db.transaction('worktreeState', 'readonly');
          const completion = done(transaction);
          const value = await requestValue<
            CloudTerminalWorktreeRecord | undefined
          >(
            transaction
              .objectStore('worktreeState')
              .get([accountKey, worktreeId]),
          );
          await completion;
          if (
            generation(accountKey, worktreeId) !== epoch ||
            revoked.has(accountKey) ||
            closed
          )
            return null;
          if (value) layouts.set(id, value);
          else layouts.delete(id);
        } catch {
          degrade();
        }
      }
      return generation(accountKey, worktreeId) !== epoch ||
        revoked.has(accountKey) ||
        closed
        ? null
        : (layouts.get(id) ?? null);
    },
    async putWorktreeState(record) {
      if (revoked.has(record.accountKey) || closed) return;
      layouts.set(key(record.accountKey, record.worktreeId), record);
      await write(
        'worktreeState',
        record.accountKey,
        record.worktreeId,
        (store) => {
          store.put(record);
        },
      );
    },
    async listTerminals(accountKey, worktreeId) {
      if (revoked.has(accountKey) || closed) return [];
      const epoch = generation(accountKey, worktreeId);
      const db = handle ?? (await open());
      if (generation(accountKey, worktreeId) !== epoch) return [];
      if (db) {
        try {
          const transaction = db.transaction('terminals', 'readonly');
          const completion = done(transaction);
          const values = await requestValue<CloudTerminalRecord[]>(
            transaction
              .objectStore('terminals')
              .index('byWorktree')
              .getAll([accountKey, worktreeId]),
          );
          await completion;
          if (
            generation(accountKey, worktreeId) !== epoch ||
            revoked.has(accountKey) ||
            closed
          )
            return [];
          for (const [id, value] of terminals)
            if (
              value.accountKey === accountKey &&
              value.worktreeId === worktreeId
            )
              terminals.delete(id);
          for (const value of values) {
            const status = deletionStatus(
              accountKey,
              worktreeId,
              value.terminalId,
            );
            if (status === 'unavailable') continue;
            if (status === 'deleted') {
              // A failed close must stay hidden while its durable erase retries.
              await deleteTerminal(
                accountKey,
                worktreeId,
                value.terminalId,
              ).catch(() => {});
              continue;
            }
            terminals.set(key(accountKey, worktreeId, value.terminalId), {
              ...value,
              scrollbackLines: boundCloudTerminalScrollback(
                value.scrollbackLines,
              ),
            });
          }
        } catch {
          degrade();
        }
      }
      return generation(accountKey, worktreeId) !== epoch ||
        revoked.has(accountKey) ||
        closed
        ? []
        : [...terminals.values()].filter(
            (value) =>
              value.accountKey === accountKey &&
              value.worktreeId === worktreeId &&
              deletionStatus(accountKey, worktreeId, value.terminalId) ===
                'present',
          );
    },
    async putTerminal(record) {
      if (
        revoked.has(record.accountKey) ||
        closed ||
        deletionStatus(
          record.accountKey,
          record.worktreeId,
          record.terminalId,
        ) !== 'present'
      )
        return;
      const saved = {
        ...record,
        session: { ...record.session },
        scrollbackLines: boundCloudTerminalScrollback(record.scrollbackLines),
      };
      terminals.set(
        key(record.accountKey, record.worktreeId, record.terminalId),
        saved,
      );
      await write(
        'terminals',
        record.accountKey,
        record.worktreeId,
        (store) => {
          // Recheck after an asynchronous database open: close may have won.
          if (
            deletionStatus(
              record.accountKey,
              record.worktreeId,
              record.terminalId,
            ) === 'present'
          )
            store.put(saved);
        },
      );
    },
    deleteTerminal,
    async clearWorktree(accountKey, worktreeId) {
      generations.set(
        key(accountKey, worktreeId),
        generation(accountKey, worktreeId) + 1,
      );
      eraseMemory(accountKey, worktreeId);
      await erase(accountKey, worktreeId);
    },
    async revokeAccount(accountKey) {
      revoked.add(accountKey);
      eraseMemory(accountKey);
      await erase(accountKey);
    },
    close() {
      closed = true;
      handle?.close();
      terminals.clear();
      layouts.clear();
    },
  };
}
