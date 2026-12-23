import { lstat, mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  CANOPY_OUTCOME_UNKNOWN_CODE,
  CORE_REMOTE_CONTROL_HOST_ERROR_CODES,
  CoreRemoteControlHostFileSchema,
  type CoreRemoteControlHostFile,
} from '@canopy/protocol/canopy-core';
import { REMOTE_CONTROL_LABEL } from '@canopy/protocol/ui-labels';
import type {
  PlatformOperatingSystem,
  PlatformSecureFileServices,
} from '../../platform/platform-services';
import { CanopyOperationError } from '../../runtime/errors';
import { writeFileAtomicallyDurably } from '../app-advisor/instructions-store';
import { remoteControlDeviceIdForPublicKey } from '../vault/remote-control-device-id-record';

/**
 * The host's own list (CAN-10761): the core-owned `remote_control_host`
 * namespace, one JSON file under the data root, written only by this store.
 * It keeps whether the host accepts browsers, its public identity and the
 * paired devices; the key is in the vault. A damaged or newer file fails
 * closed: nothing is served from it and nothing overwrites it. On POSIX the
 * folder and the file are owner-only (0700 and 0600), checked through the
 * platform's file port: a read refuses either otherwise, since the paired
 * devices are who may reach this computer, and a write sets and checks the
 * staged file before it replaces the list. A write flushes the list's folder
 * and the data root that holds the folder. One whose flush fails after the
 * new list is in place counts as made (it is what every read sees now), but
 * its caller hears the outcome is unknown: it is durable only once a later
 * write flushes again.
 * core-daemon is the list's only writer. It validates the list when it
 * first reads it after start and before every write, then serves its own
 * copy; it never polls the file, so an edit made while it runs is not seen
 * until the next start. Writes run one at a time, in call order; reads are
 * not ordered against in-flight writes, so a caller outside the module's
 * serialized chain must order them itself (see PR2a).
 * Windows has no owner-only list yet: there the list is never read or
 * written, so a planted one is never trusted, and enable refuses.
 */

export const REMOTE_CONTROL_HOST_FILE = join('remote-control', 'host.json');

export interface RemoteControlHostStoreIo {
  read(this: void, path: string): Promise<string | null>;
  write(this: void, path: string, contents: string): Promise<void>;
}

function missing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

/** The new list is in place, but its folder flush failed. */
export class RemoteControlHostListUnflushedError extends Error {
  constructor() {
    super('The host list did not flush.');
    this.name = 'RemoteControlHostListUnflushedError';
  }
}

/** No list on a platform without an owner-only one: off, no host, no devices. */
const NO_LIST_IO: RemoteControlHostStoreIo = {
  read: () => Promise.resolve(null),
  write: () =>
    Promise.reject(new Error('This platform keeps no host list yet.')),
};

/** The list on disk, owner-only and flushed, through the platform's file port. */
function secureFileIo(
  secureFiles: PlatformSecureFileServices,
  os: PlatformOperatingSystem,
): RemoteControlHostStoreIo {
  const ownerOnly = async (
    path: string,
    kind: 'file' | 'directory',
    action: 'verify' | 'restrict',
  ): Promise<void> => {
    const entry = await lstat(path);
    if (
      entry.isSymbolicLink() ||
      (kind === 'file'
        ? !entry.isFile() || entry.nlink !== 1
        : !entry.isDirectory())
    )
      throw new Error('The host list is not a plain file.');
    const checked = await secureFiles.permissions({
      path,
      kind,
      mode: 'owner-only',
      action,
    });
    if (checked.state !== 'private')
      throw new Error('The host list is not owner-only.');
  };
  return {
    read: async (path) => {
      try {
        await ownerOnly(dirname(path), 'directory', 'verify');
        await ownerOnly(path, 'file', 'verify');
        return await readFile(path, 'utf8');
      } catch (error) {
        if (missing(error)) return null;
        throw error;
      }
    },
    write: async (path, contents) => {
      const folder = dirname(path);
      await mkdir(folder, { recursive: true, mode: 0o700 });
      await ownerOnly(folder, 'directory', 'restrict');
      let flushed = true;
      const flush = async (directory: string): Promise<void> => {
        try {
          await secureFiles.syncDirectory(directory);
        } catch (error) {
          flushed = false;
          throw error;
        }
      };
      await writeFileAtomicallyDurably(path, contents, {
        mode: 0o600,
        platform: os,
        tempPrefix: '.host.json.',
        // Owner-only before it can replace the list, never after.
        beforeRename: (staged) => ownerOnly(staged, 'file', 'restrict'),
        syncDirectory: flush,
      });
      // The data root keeps the folder's own entry: a first write made the
      // folder, and every write flushes it again, so a retry does too.
      await flush(dirname(folder)).catch(() => undefined);
      if (!flushed) throw new RemoteControlHostListUnflushedError();
    },
  };
}

/** Whether this platform keeps an owner-only host list (POSIX modes only). */
export function remoteControlHostListSupported(
  secureFiles: PlatformSecureFileServices,
): boolean {
  return secureFiles.permissionModel === 'posix-mode';
}

export function remoteControlHostOutcomeUnknown(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: CANOPY_OUTCOME_UNKNOWN_CODE,
    message: `This computer's ${REMOTE_CONTROL_LABEL.toLowerCase()} settings may not have been saved. Check its status before trying again.`,
    details: { effects: 'unknown' },
    retry: { kind: 'never' },
  });
}

export function remoteControlHostStoreUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: CORE_REMOTE_CONTROL_HOST_ERROR_CODES.storeUnavailable,
    message: `This computer's ${REMOTE_CONTROL_LABEL.toLowerCase()} settings can't be read.`,
    retry: { kind: 'never' },
  });
}

export interface RemoteControlHostStore {
  read(): Promise<CoreRemoteControlHostFile>;
  write(file: CoreRemoteControlHostFile): Promise<void>;
}

const EMPTY: CoreRemoteControlHostFile = Object.freeze({
  version: 1,
  enabled: false,
  host: null,
  devices: [],
});

/**
 * The host list as this store keeps it: valid against its schema, and each
 * identity's device ID the one its public key derives, so a device ID is
 * self-certifying and none repeats. Null for anything else.
 */
function checkedHostList(value: unknown): CoreRemoteControlHostFile | null {
  const parsed = CoreRemoteControlHostFileSchema.safeParse(value);
  if (!parsed.success) return null;
  const file = parsed.data;
  const bound = [...(file.host ? [file.host] : []), ...file.devices].every(
    ({ deviceId, publicKey }) =>
      remoteControlDeviceIdForPublicKey(Buffer.from(publicKey, 'base64url')) ===
      deviceId,
  );
  return bound ? file : null;
}

export function createRemoteControlHostStore(
  options: { readonly dataRoot: string } & (
    | { readonly io: RemoteControlHostStoreIo }
    | {
        readonly secureFiles: PlatformSecureFileServices;
        /** The host OS, from `PlatformServices.os`. */
        readonly os: PlatformOperatingSystem;
      }
  ),
): RemoteControlHostStore {
  const path = join(options.dataRoot, REMOTE_CONTROL_HOST_FILE);
  const io =
    'io' in options
      ? options.io
      : remoteControlHostListSupported(options.secureFiles)
        ? secureFileIo(options.secureFiles, options.os)
        : NO_LIST_IO;
  /** The file as last read or written; this store is its only writer. */
  let cached: CoreRemoteControlHostFile | null = null;
  /** Writes run one at a time, in call order. */
  let tail: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task, task);
    tail = run.catch(() => undefined);
    return run;
  };
  const load = async (): Promise<CoreRemoteControlHostFile> => {
    if (cached !== null) return cached;
    let raw: string | null;
    try {
      raw = await io.read(path);
    } catch {
      throw remoteControlHostStoreUnavailable();
    }
    if (raw === null) return EMPTY;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw remoteControlHostStoreUnavailable();
    }
    const file = checkedHostList(parsed);
    if (file === null) throw remoteControlHostStoreUnavailable();
    cached = file;
    return file;
  };
  const save = async (file: CoreRemoteControlHostFile): Promise<void> => {
    // Never write a list a later read would refuse.
    const checked = checkedHostList(file);
    if (checked === null) throw remoteControlHostStoreUnavailable();
    try {
      await io.write(path, `${JSON.stringify(checked, null, 2)}\n`);
    } catch (error) {
      if (error instanceof RemoteControlHostListUnflushedError) {
        // In place but not flushed: the new list is current.
        cached = checked;
        throw remoteControlHostOutcomeUnknown();
      }
      // What is on disk is unknown now: read it again next time.
      cached = null;
      throw remoteControlHostStoreUnavailable();
    }
    cached = checked;
  };
  return {
    read: load,
    write: (file) => exclusive(() => save(file)),
  };
}
