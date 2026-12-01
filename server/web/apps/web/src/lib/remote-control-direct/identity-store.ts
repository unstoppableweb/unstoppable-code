/**
 * This browser profile's Remote Control identity, one per account (CAN-5985).
 *
 * The Ed25519 private key is generated non-extractable and stored as a
 * CryptoKey in IndexedDB, so script can sign with it but never read it. There
 * is no plaintext fallback: when storage fails or the key is lost, the browser
 * pairs again. Switching accounts keeps each account's key for later.
 */

const DATABASE = 'canopy-remote-control';
const STORE = 'identities';
const VERSION = 1;

export interface StoredBrowserIdentity {
  accountKey: string;
  privateKey: CryptoKey;
  publicKey: CryptoKey;
  /** Raw 32-byte Ed25519 public key. */
  publicKeyRaw: Uint8Array;
  createdAt: number;
}

export class BrowserIdentityUnavailableError extends Error {
  constructor(cause: unknown) {
    super('This browser could not store its Remote control key.', { cause });
    this.name = 'BrowserIdentityUnavailableError';
  }
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function openDatabase(factory: IDBFactory): Promise<IDBDatabase> {
  const request = factory.open(DATABASE, VERSION);
  request.onupgradeneeded = () => {
    if (!request.result.objectStoreNames.contains(STORE))
      request.result.createObjectStore(STORE, { keyPath: 'accountKey' });
  };
  return requestResult(request);
}

function isStoredIdentity(
  value: unknown,
  accountKey: string,
): value is StoredBrowserIdentity {
  return (
    typeof value === 'object' &&
    value !== null &&
    'accountKey' in value &&
    value.accountKey === accountKey &&
    'privateKey' in value &&
    value.privateKey instanceof CryptoKey &&
    !value.privateKey.extractable &&
    value.privateKey.algorithm.name === 'Ed25519' &&
    'publicKey' in value &&
    value.publicKey instanceof CryptoKey &&
    'publicKeyRaw' in value &&
    value.publicKeyRaw instanceof Uint8Array &&
    value.publicKeyRaw.byteLength === 32 &&
    'createdAt' in value &&
    typeof value.createdAt === 'number'
  );
}

export interface BrowserIdentityStore {
  /** The account's identity, or null when this browser never paired it. */
  load(accountKey: string): Promise<StoredBrowserIdentity | null>;
  /** Loads the account's identity, creating it on first use. */
  loadOrCreate(accountKey: string): Promise<StoredBrowserIdentity>;
  /** Forgets one account's key; the next connection pairs again. */
  reset(accountKey: string): Promise<void>;
}

export function createBrowserIdentityStore(
  options: { indexedDB?: IDBFactory; subtle?: SubtleCrypto } = {},
): BrowserIdentityStore {
  const factory = options.indexedDB ?? globalThis.indexedDB;
  const subtle = options.subtle ?? globalThis.crypto?.subtle;
  let database: Promise<IDBDatabase> | null = null;
  // Concurrent first uses in one context must not create two keys.
  const creating = new Map<string, Promise<StoredBrowserIdentity>>();

  function db(): Promise<IDBDatabase> {
    if (!factory) throw new BrowserIdentityUnavailableError('no IndexedDB');
    database ??= openDatabase(factory).catch((error: unknown) => {
      database = null;
      throw new BrowserIdentityUnavailableError(error);
    });
    return database;
  }

  async function load(
    accountKey: string,
  ): Promise<StoredBrowserIdentity | null> {
    const handle = await db();
    const value: unknown = await requestResult(
      handle.transaction(STORE, 'readonly').objectStore(STORE).get(accountKey),
    );
    return isStoredIdentity(value, accountKey) ? value : null;
  }

  async function create(accountKey: string): Promise<StoredBrowserIdentity> {
    if (!subtle) throw new BrowserIdentityUnavailableError('no WebCrypto');
    const handle = await db();
    const pair = await subtle.generateKey({ name: 'Ed25519' }, false, [
      'sign',
      'verify',
    ]);
    if (!('privateKey' in pair))
      throw new BrowserIdentityUnavailableError('unexpected key type');
    const identity: StoredBrowserIdentity = {
      accountKey,
      privateKey: pair.privateKey,
      publicKey: pair.publicKey,
      publicKeyRaw: new Uint8Array(
        await subtle.exportKey('raw', pair.publicKey),
      ),
      createdAt: Date.now(),
    };
    // `add` refuses to overwrite: another tab may have created one first.
    const transaction = handle.transaction(STORE, 'readwrite');
    transaction.objectStore(STORE).add(identity);
    const added = await new Promise<boolean>((resolve) => {
      transaction.oncomplete = () => resolve(true);
      transaction.onerror = (event) => {
        event.preventDefault();
        resolve(false);
      };
      transaction.onabort = () => resolve(false);
    });
    if (added) return identity;
    const existing = await load(accountKey);
    if (!existing)
      throw new BrowserIdentityUnavailableError('identity write failed');
    return existing;
  }

  return {
    load,
    async loadOrCreate(accountKey) {
      const existing = await load(accountKey);
      if (existing) return existing;
      const pending = creating.get(accountKey);
      if (pending) return pending;
      const started = create(accountKey).finally(() =>
        creating.delete(accountKey),
      );
      creating.set(accountKey, started);
      return started;
    },
    async reset(accountKey) {
      const handle = await db();
      const transaction = handle.transaction(STORE, 'readwrite');
      transaction.objectStore(STORE).delete(accountKey);
      await new Promise<void>((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
        transaction.onabort = () => reject(transaction.error);
      });
    },
  };
}
