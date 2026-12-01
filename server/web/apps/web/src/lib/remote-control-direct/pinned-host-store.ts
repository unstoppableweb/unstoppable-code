/**
 * The computers this browser profile has paired with, one list per account
 * (CAN-5985). A pin records the host's Ed25519 public key, so later control
 * sessions refuse any other key for that device ID, plus the name to show
 * while the computer is offline. A pin is written only after the host
 * approved the pairing; it is not a secret, and losing it means pairing again.
 */
import { isDeviceId } from '@canopy/protocol/device-relay';
import { z } from 'zod';

const DATABASE = 'canopy-remote-control-hosts';
const STORE = 'pins';
const VERSION = 1;
/** Matches the owner's computer list bound. */
const MAX_PINS = 64;

export const PinnedHostSchema = z.object({
  deviceId: z.string().refine(isDeviceId),
  publicKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  name: z.string().min(1).max(120),
  pairedAt: z.number().int().nonnegative(),
});
export type PinnedHost = z.infer<typeof PinnedHostSchema>;

const RecordSchema = z.object({
  accountKey: z.string().min(1),
  hosts: z.array(PinnedHostSchema).max(MAX_PINS),
});

export class PinnedHostStoreUnavailableError extends Error {
  constructor(cause: unknown) {
    super('This browser could not read its paired computers.', { cause });
    this.name = 'PinnedHostStoreUnavailableError';
  }
}

export interface PinnedHostStore {
  list(accountKey: string): Promise<PinnedHost[]>;
  /** Adds or replaces the pin for `host.deviceId`. */
  put(accountKey: string, host: PinnedHost): Promise<void>;
  /** Forgets every pin for the account. */
  clear(accountKey: string): Promise<void>;
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  const done = new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
  // Observed here too, so a read that fails first leaves no unhandled rejection.
  done.catch(() => undefined);
  return done;
}

export function createPinnedHostStore(
  options: { indexedDB?: IDBFactory } = {},
): PinnedHostStore {
  const factory = options.indexedDB ?? globalThis.indexedDB;
  let database: Promise<IDBDatabase> | null = null;

  function db(): Promise<IDBDatabase> {
    if (!factory)
      return Promise.reject(
        new PinnedHostStoreUnavailableError('no IndexedDB'),
      );
    database ??= (async () => {
      const request = factory.open(DATABASE, VERSION);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(STORE))
          request.result.createObjectStore(STORE, { keyPath: 'accountKey' });
      };
      return requestResult(request);
    })().catch((error: unknown) => {
      database = null;
      throw new PinnedHostStoreUnavailableError(error);
    });
    return database;
  }

  async function read(
    store: IDBObjectStore,
    accountKey: string,
  ): Promise<PinnedHost[]> {
    const value: unknown = await requestResult(store.get(accountKey));
    const parsed = RecordSchema.safeParse(value);
    return parsed.success && parsed.data.accountKey === accountKey
      ? parsed.data.hosts
      : [];
  }

  async function guarded<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof PinnedHostStoreUnavailableError) throw error;
      throw new PinnedHostStoreUnavailableError(error);
    }
  }

  return {
    list: (accountKey) =>
      guarded(async () => {
        const handle = await db();
        return read(
          handle.transaction(STORE, 'readonly').objectStore(STORE),
          accountKey,
        );
      }),
    put: (accountKey, host) =>
      guarded(async () => {
        const pin = PinnedHostSchema.parse(host);
        const handle = await db();
        const transaction = handle.transaction(STORE, 'readwrite');
        const store = transaction.objectStore(STORE);
        const done = transactionDone(transaction);
        const hosts = (await read(store, accountKey)).filter(
          (existing) => existing.deviceId !== pin.deviceId,
        );
        hosts.push(pin);
        hosts.sort((left, right) => right.pairedAt - left.pairedAt);
        store.put({ accountKey, hosts: hosts.slice(0, MAX_PINS) });
        await done;
      }),
    clear: (accountKey) =>
      guarded(async () => {
        const handle = await db();
        const transaction = handle.transaction(STORE, 'readwrite');
        const done = transactionDone(transaction);
        transaction.objectStore(STORE).delete(accountKey);
        await done;
      }),
  };
}
