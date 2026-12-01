/**
 * Whether this browser can hold an end-to-end encrypted Remote Control
 * connection (CAN-5985). Each check exercises the real primitive, because a
 * present property can still throw: Ed25519 sign/verify, X25519 key agreement,
 * raw deflate both ways, storing a non-extractable key in IndexedDB, and a
 * worker that can own the connection for every tab.
 */

export type DirectSupportGap =
  | 'webcrypto'
  | 'ed25519'
  | 'x25519'
  | 'compression'
  | 'key_storage'
  | 'tab_coordination';

export type DirectSupport =
  | { supported: true; owner: 'shared-worker' | 'leader-tab' }
  | { supported: false; missing: readonly DirectSupportGap[] };

const PROBE_DATABASE = 'canopy-remote-control-probe';

async function probeEd25519(subtle: SubtleCrypto): Promise<boolean> {
  try {
    const pair = await subtle.generateKey({ name: 'Ed25519' }, false, [
      'sign',
      'verify',
    ]);
    if (!('privateKey' in pair)) return false;
    const message = new Uint8Array([1, 2, 3]);
    const signature = await subtle.sign(
      { name: 'Ed25519' },
      pair.privateKey,
      message,
    );
    const raw = await subtle.exportKey('raw', pair.publicKey);
    return (
      raw.byteLength === 32 &&
      (await subtle.verify(
        { name: 'Ed25519' },
        pair.publicKey,
        signature,
        message,
      ))
    );
  } catch {
    return false;
  }
}

async function probeX25519(subtle: SubtleCrypto): Promise<boolean> {
  try {
    const usages: KeyUsage[] = ['deriveBits'];
    const left = await subtle.generateKey({ name: 'X25519' }, false, usages);
    const right = await subtle.generateKey({ name: 'X25519' }, false, usages);
    if (!('privateKey' in left) || !('privateKey' in right)) return false;
    const bits = await subtle.deriveBits(
      { name: 'X25519', public: right.publicKey },
      left.privateKey,
      256,
    );
    return bits.byteLength === 32;
  } catch {
    return false;
  }
}

async function pipeBytes(
  bytes: Uint8Array<ArrayBuffer>,
  transform: CompressionStream | DecompressionStream,
): Promise<Uint8Array<ArrayBuffer>> {
  const output = new Blob([bytes]).stream().pipeThrough(transform);
  return new Uint8Array(await new Response(output).arrayBuffer());
}

async function probeCompression(): Promise<boolean> {
  if (
    typeof CompressionStream !== 'function' ||
    typeof DecompressionStream !== 'function'
  )
    return false;
  try {
    const input = new TextEncoder().encode('canopy'.repeat(64));
    const compressed = await pipeBytes(
      input,
      new CompressionStream('deflate-raw'),
    );
    const restored = await pipeBytes(
      compressed,
      new DecompressionStream('deflate-raw'),
    );
    return (
      compressed.byteLength < input.byteLength &&
      restored.byteLength === input.byteLength &&
      restored.every((byte, index) => byte === input[index])
    );
  } catch {
    return false;
  }
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** Stores and reads back a non-extractable key, then deletes the probe database. */
async function probeKeyStorage(
  subtle: SubtleCrypto,
  database: string = PROBE_DATABASE,
): Promise<boolean> {
  const factory = globalThis.indexedDB;
  if (!factory) return false;
  try {
    const key = await subtle.generateKey({ name: 'Ed25519' }, false, ['sign']);
    if (!('privateKey' in key)) return false;
    const open = factory.open(database, 1);
    open.onupgradeneeded = () => open.result.createObjectStore('keys');
    const db = await requestResult(open);
    try {
      const write = db.transaction('keys', 'readwrite');
      write.objectStore('keys').put(key.privateKey, 'probe');
      await new Promise<void>((resolve, reject) => {
        write.oncomplete = () => resolve();
        write.onerror = () => reject(write.error);
        write.onabort = () => reject(write.error);
      });
      const stored: unknown = await requestResult(
        db.transaction('keys', 'readonly').objectStore('keys').get('probe'),
      );
      if (!(stored instanceof CryptoKey) || stored.extractable) return false;
      await subtle.sign({ name: 'Ed25519' }, stored, new Uint8Array([1]));
      return true;
    } finally {
      db.close();
      factory.deleteDatabase(database);
    }
  } catch {
    return false;
  }
}

/**
 * The fallback owner: one tab per account holds a Web Lock, runs the owner
 * in a dedicated worker, and serves the other tabs over BroadcastChannel.
 */
export function leaderTabAvailable(): boolean {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  return (
    locks !== undefined &&
    typeof BroadcastChannel === 'function' &&
    typeof Worker === 'function'
  );
}

function tabCoordination(): 'shared-worker' | 'leader-tab' | null {
  if (typeof SharedWorker === 'function') return 'shared-worker';
  return leaderTabAvailable() ? 'leader-tab' : null;
}

/**
 * Key storage where this code runs, for an owner context the page probe
 * cannot see into: WebKit stores the key from a page or a dedicated worker
 * but refuses to clone it into IndexedDB from a SharedWorker. Each call uses
 * its own probe database, so tabs probing one worker at once do not collide.
 */
export async function probeOwnerKeyStorage(): Promise<boolean> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return false;
  return probeKeyStorage(
    subtle,
    `${PROBE_DATABASE}-${globalThis.crypto.randomUUID()}`,
  );
}

let cached: Promise<DirectSupport> | null = null;

/** Probes once per page; the answer does not change while it is open. */
export function probeDirectRemoteControlSupport(): Promise<DirectSupport> {
  cached ??= (async (): Promise<DirectSupport> => {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) return { supported: false, missing: ['webcrypto'] };
    const [ed25519, x25519, compression, keyStorage] = await Promise.all([
      probeEd25519(subtle),
      probeX25519(subtle),
      probeCompression(),
      probeKeyStorage(subtle),
    ]);
    const owner = tabCoordination();
    const missing: DirectSupportGap[] = [];
    if (!ed25519) missing.push('ed25519');
    if (!x25519) missing.push('x25519');
    if (!compression) missing.push('compression');
    if (!keyStorage) missing.push('key_storage');
    if (!owner) missing.push('tab_coordination');
    return owner && missing.length === 0
      ? { supported: true, owner }
      : { supported: false, missing };
  })();
  return cached;
}
