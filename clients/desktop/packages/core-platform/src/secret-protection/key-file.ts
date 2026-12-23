import { createHash, timingSafeEqual } from 'node:crypto';
import { mkdir, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type {
  PlatformKeySlot,
  PlatformKeySlotCallOptions,
  PlatformKeySlotDeleteResult,
  PlatformKeySlotReadResult,
  PlatformKeySlotWriteOptions,
  PlatformKeySlotWriteResult,
  PlatformSecretProtectionCallOptions,
  PlatformSecretProtectionServices,
  PlatformSecretProtectionState,
} from '@canopy/core-runtime';
import { errorCode } from '../secure-files/shared';
import type { KeychainNamespace } from './policy';
import {
  createPrivateFile,
  pathAbsent,
  privateDirectory,
  readPrivateFile,
  replacePrivateFile,
  type PrivateFileServices,
} from './private-file';

/*
 * CAN-10781 (b1): the vault's key slot as a 0600 file owned by the service
 * user, for headless Linux servers that chose it at service install. The KEK
 * is plaintext at rest, protected only by Unix permissions; the vault entries
 * stay sealed. Never a fallback: only an explicit selection composes it.
 * Never prompts. Refuses without repair. Local filesystems only.
 */

/** `<secure>/vault-key/`: not `vault-key-slots`, the native catalog member. */
export const SERVER_KEY_FILE_FOLDER = 'vault-key';

export function serverKeyFileFolder(secureDataRoot: string): string {
  if (!isAbsolute(secureDataRoot))
    throw new TypeError('The vault secure root must be absolute.');
  return join(secureDataRoot, SERVER_KEY_FILE_FOLDER);
}

const MAGIC = Buffer.from('CNPYVKEY', 'latin1');
const VERSION = 1;
const MAX_MATERIAL = 1024;
const DIGEST_BYTES = 32;
const HEADER_BYTES = MAGIC.byteLength + 1 + 2;
const MAX_FILE_BYTES =
  HEADER_BYTES + DIGEST_BYTES + MAX_MATERIAL + DIGEST_BYTES;

function sha256(...parts: readonly Uint8Array[]): Buffer {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(part);
  return hash.digest();
}

/** Binds a file to its format, brand+build service, authority and slot. */
function namespaceDigest(namespace: KeychainNamespace, slot: string): Buffer {
  return sha256(
    Buffer.from(
      `canopy.vault.key-file.v${VERSION}\0${namespace.service}\0${namespace.authorityId}\0${slot}`,
      'utf8',
    ),
  );
}

/** The caller zeroes the result. */
function encode(material: Uint8Array, digest: Buffer): Buffer {
  const body = HEADER_BYTES + DIGEST_BYTES + material.byteLength;
  const bytes = Buffer.alloc(body + DIGEST_BYTES);
  MAGIC.copy(bytes, 0);
  bytes.writeUInt8(VERSION, MAGIC.byteLength);
  bytes.writeUInt16BE(material.byteLength, MAGIC.byteLength + 1);
  digest.copy(bytes, HEADER_BYTES);
  bytes.set(material, HEADER_BYTES + DIGEST_BYTES);
  sha256(bytes.subarray(0, body)).copy(bytes, body);
  return bytes;
}

/** A fresh copy of the material, or null for anything malformed or foreign. */
function decode(bytes: Buffer, digest: Buffer): Uint8Array | null {
  if (bytes.byteLength < HEADER_BYTES + DIGEST_BYTES * 2 + 1) return null;
  if (!bytes.subarray(0, MAGIC.byteLength).equals(MAGIC)) return null;
  if (bytes.readUInt8(MAGIC.byteLength) !== VERSION) return null;
  const length = bytes.readUInt16BE(MAGIC.byteLength + 1);
  const body = HEADER_BYTES + DIGEST_BYTES + length;
  if (length < 1 || length > MAX_MATERIAL) return null;
  if (bytes.byteLength !== body + DIGEST_BYTES) return null;
  if (
    !timingSafeEqual(
      bytes.subarray(HEADER_BYTES, HEADER_BYTES + DIGEST_BYTES),
      digest,
    )
  )
    return null;
  if (
    !timingSafeEqual(
      sha256(bytes.subarray(0, body)),
      bytes.subarray(body, body + DIGEST_BYTES),
    )
  )
    return null;
  return new Uint8Array(bytes.subarray(HEADER_BYTES + DIGEST_BYTES, body));
}

function slotName(slot: PlatformKeySlot): string {
  const name = slot?.name;
  if (
    typeof name !== 'string' ||
    name.length < 1 ||
    name.length > 64 ||
    !/^[a-z0-9]/.test(name) ||
    /[^a-z0-9-]/.test(name)
  )
    throw new TypeError('Invalid key slot.');
  return name;
}

function validInteraction(options: PlatformKeySlotCallOptions): void {
  if (options.interaction !== 'never' && options.interaction !== 'allowed')
    throw new TypeError('Invalid key-slot interaction.');
}

const BLOCKED_UNAVAILABLE = Object.freeze({
  kind: 'blocked',
  reason: 'unavailable',
} as const);
const BLOCKED_DENIED = Object.freeze({
  kind: 'blocked',
  reason: 'denied',
} as const);

async function writeKeyFile(
  mode: 'create' | 'replace',
  path: string,
  bytes: Uint8Array,
  secureFiles: PrivateFileServices,
): Promise<PlatformKeySlotWriteResult> {
  if (mode === 'replace') {
    const replaced = await replacePrivateFile(path, bytes, secureFiles);
    if (replaced.kind === 'replaced') return { kind: 'written' };
    if (replaced.kind === 'denied') return BLOCKED_DENIED;
    return { kind: replaced.kind };
  }
  const created = await createPrivateFile(path, bytes, secureFiles);
  switch (created.kind) {
    case 'created':
      return { kind: 'written' };
    case 'exists':
      return { kind: 'conflict' };
    case 'denied':
      return BLOCKED_DENIED;
    default:
      return { kind: created.kind };
  }
}

export interface KeyFileSecretProtectionOptions {
  readonly secureDataRoot: string;
  /** Undefined without a local authority: every call is refused. */
  readonly namespace: KeychainNamespace | undefined;
  readonly secureFiles: PrivateFileServices;
}

/** POSIX only. One call at a time; callers own lifetime tracking and drain. */
export function createKeyFileSecretProtection(
  options: KeyFileSecretProtectionOptions,
): PlatformSecretProtectionServices {
  const folder = serverKeyFileFolder(options.secureDataRoot);
  const namespace = options.namespace && { ...options.namespace };
  const { secureFiles } = options;
  let tail: Promise<unknown> = Promise.resolve();
  /*
   * Slots whose last write ended uncertain: readable bytes may not be on
   * disk, so they never read present until a write succeeds. No re-sync:
   * after a failed fsync, Linux may report a later one clean without writing
   * the data. A new process reads whatever survived.
   */
  const undurable = new Set<string>();

  /**
   * Starts no work after the signal aborts. Without an authority it touches
   * no file and returns `unbound`; unexpected errors, raised before anything
   * changed, become `fallback`.
   */
  function serialized<T>(
    signal: AbortSignal,
    results: { readonly unbound: T; readonly fallback: T },
    body: (namespace: KeychainNamespace) => Promise<T>,
  ): Promise<T> {
    signal.throwIfAborted();
    const { unbound, fallback } = results;
    const run = tail.then(async (): Promise<T> => {
      signal.throwIfAborted();
      if (!namespace) return unbound;
      try {
        return await body(namespace);
      } catch (error) {
        if (signal.aborted && error === signal.reason) throw error;
        return fallback;
      }
    });
    tail = run.catch(() => undefined);
    return run;
  }

  const file = (name: string): string => join(folder, `${name}.key`);

  /** Creates the folder private, or verifies an existing one, then syncs its entry. */
  async function ensureFolder(): Promise<
    'ready' | 'insecure' | 'denied' | 'failed'
  > {
    let created = false;
    try {
      await mkdir(folder, { mode: 0o700 });
      created = true;
    } catch (error) {
      const code = errorCode(error);
      if (code === 'EACCES' || code === 'EPERM') return 'denied';
      if (code !== 'EEXIST') return 'failed';
    }
    const checked = await secureFiles.permissions({
      path: folder,
      kind: 'directory',
      mode: 'owner-only',
      action: created ? 'restrict' : 'verify',
    });
    if (checked.state !== 'private') return 'insecure';
    // Also when it existed: a run that stopped before this sync left the
    // folder's entry unsynced, and a key inside it is durable only with it.
    await secureFiles.syncDirectory(options.secureDataRoot);
    return 'ready';
  }

  return {
    backend: 'server_file',
    async status(
      call: PlatformSecretProtectionCallOptions,
    ): Promise<PlatformSecretProtectionState> {
      const failed: PlatformSecretProtectionState = {
        state: 'unavailable',
        reason: 'backend_failed',
      };
      const unbound: PlatformSecretProtectionState = {
        state: 'unavailable',
        reason: 'authority_unavailable',
      };
      return serialized(
        call.signal,
        { unbound, fallback: failed },
        async () => {
          const state = await privateDirectory(folder, secureFiles);
          return state === false ? failed : { state: 'available' };
        },
      );
    },
    async readKeySlot(
      slot: PlatformKeySlot,
      call: PlatformKeySlotCallOptions,
    ): Promise<PlatformKeySlotReadResult> {
      const name = slotName(slot);
      validInteraction(call);
      return serialized<PlatformKeySlotReadResult>(
        call.signal,
        { unbound: BLOCKED_UNAVAILABLE, fallback: BLOCKED_UNAVAILABLE },
        async (bound) => {
          const state = await privateDirectory(folder, secureFiles);
          if (state === null) return { kind: 'absent' };
          if (!state) return BLOCKED_UNAVAILABLE;
          const read = await readPrivateFile(
            file(name),
            MAX_FILE_BYTES,
            secureFiles,
          );
          switch (read.kind) {
            case 'absent':
              return { kind: 'absent' };
            case 'oversized':
              return { kind: 'corrupt' };
            case 'refused':
              return read.reason === 'denied'
                ? BLOCKED_DENIED
                : BLOCKED_UNAVAILABLE;
            case 'read':
              try {
                if (undurable.has(name)) return BLOCKED_UNAVAILABLE;
                const material = decode(
                  read.bytes,
                  namespaceDigest(bound, name),
                );
                return material
                  ? { kind: 'present', material }
                  : { kind: 'corrupt' };
              } finally {
                read.bytes.fill(0);
              }
          }
        },
      );
    },
    async writeKeySlot(
      slot: PlatformKeySlot,
      material: Uint8Array,
      call: PlatformKeySlotWriteOptions,
    ): Promise<PlatformKeySlotWriteResult> {
      const name = slotName(slot);
      validInteraction(call);
      if (call.mode !== 'create' && call.mode !== 'replace')
        throw new TypeError('Invalid key-slot mode.');
      if (
        !(material instanceof Uint8Array) ||
        material.byteLength < 1 ||
        material.byteLength > MAX_MATERIAL
      )
        throw new TypeError('Invalid key-slot material.');
      call.signal.throwIfAborted();
      const owned = new Uint8Array(material);
      try {
        return await serialized<PlatformKeySlotWriteResult>(
          call.signal,
          { unbound: BLOCKED_UNAVAILABLE, fallback: { kind: 'failed' } },
          async (bound) => {
            const path = file(name);
            if (call.mode === 'replace') {
              const state = await privateDirectory(folder, secureFiles);
              if (state === null) return { kind: 'conflict' };
              if (!state) return BLOCKED_UNAVAILABLE;
              if (await pathAbsent(path)) return { kind: 'conflict' };
              const checked = await secureFiles.permissions({
                path,
                kind: 'file',
                mode: 'owner-only',
                action: 'verify',
              });
              if (checked.state !== 'private') return BLOCKED_UNAVAILABLE;
            } else {
              const folderState = await ensureFolder();
              if (folderState === 'denied') return BLOCKED_DENIED;
              if (folderState === 'insecure') return BLOCKED_UNAVAILABLE;
              if (folderState === 'failed') return { kind: 'failed' };
            }
            // The commit point: nothing has changed the slot before it.
            call.signal.throwIfAborted();
            const bytes = encode(owned, namespaceDigest(bound, name));
            let written: PlatformKeySlotWriteResult;
            try {
              written = await writeKeyFile(call.mode, path, bytes, secureFiles);
            } finally {
              bytes.fill(0);
            }
            if (written.kind === 'uncertain') undurable.add(name);
            if (written.kind === 'written') undurable.delete(name);
            return written;
          },
        );
      } finally {
        owned.fill(0);
      }
    },
    async deleteKeySlot(
      slot: PlatformKeySlot,
      call: PlatformKeySlotCallOptions,
    ): Promise<PlatformKeySlotDeleteResult> {
      const name = slotName(slot);
      validInteraction(call);
      return serialized<PlatformKeySlotDeleteResult>(
        call.signal,
        { unbound: BLOCKED_UNAVAILABLE, fallback: BLOCKED_UNAVAILABLE },
        async () => {
          const state = await privateDirectory(folder, secureFiles);
          if (state === null) return { kind: 'absent' };
          if (!state) return BLOCKED_UNAVAILABLE;
          call.signal.throwIfAborted();
          try {
            await unlink(file(name));
          } catch (error) {
            const code = errorCode(error);
            if (code === 'ENOENT') return { kind: 'absent' };
            return code === 'EACCES' || code === 'EPERM'
              ? BLOCKED_DENIED
              : BLOCKED_UNAVAILABLE;
          }
          try {
            await secureFiles.syncDirectory(folder);
          } catch {
            return { kind: 'uncertain' };
          }
          return { kind: 'deleted' };
        },
      );
    },
  };
}
