import { lstat, mkdir, readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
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

export class RemoteControlHostListUnflushedError extends Error {
  constructor() {
    super('The host list did not flush.');
    this.name = 'RemoteControlHostListUnflushedError';
  }
}

const NO_LIST_IO: RemoteControlHostStoreIo = {
  read: () => Promise.resolve(null),
  write: () =>
    Promise.reject(new Error('This platform keeps no host list yet.')),
};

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
        tempPrefix: `.${basename(path)}.`,
        beforeRename: (staged) => ownerOnly(staged, 'file', 'restrict'),
        syncDirectory: flush,
      });
      await flush(dirname(folder)).catch(() => undefined);
      if (!flushed) throw new RemoteControlHostListUnflushedError();
    },
  };
}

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

export interface RemoteControlFileStore<File> {
  read(): Promise<File>;
  write(file: File): Promise<void>;
}

export type RemoteControlHostStore =
  RemoteControlFileStore<CoreRemoteControlHostFile>;

export type RemoteControlFileStoreOptions = { readonly dataRoot: string } & (
  | { readonly io: RemoteControlHostStoreIo }
  | {
      readonly secureFiles: PlatformSecureFileServices;
      readonly os: PlatformOperatingSystem;
    }
);

export async function remoteDeviceProjects(
  store: Pick<RemoteControlHostStore, 'read'>,
  deviceId: string,
): Promise<readonly string[] | undefined> {
  const { enabled, devices } = await store.read();
  return enabled
    ? devices.find((device) => device.deviceId === deviceId)?.workspaceIds
    : undefined;
}

const EMPTY: CoreRemoteControlHostFile = Object.freeze({
  version: 1,
  enabled: false,
  host: null,
  devices: [],
});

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
  options: RemoteControlFileStoreOptions,
): RemoteControlHostStore {
  return createRemoteControlFileStore(options, {
    name: REMOTE_CONTROL_HOST_FILE,
    empty: EMPTY,
    check: checkedHostList,
  });
}

export function createRemoteControlFileStore<File>(
  options: RemoteControlFileStoreOptions,
  kept: {
    readonly name: string;
    readonly empty: File;
    readonly everyPlatform?: true;
    readonly check: (value: unknown) => File | null;
  },
): RemoteControlFileStore<File> {
  const path = join(options.dataRoot, kept.name);
  const io =
    'io' in options
      ? options.io
      : kept.everyPlatform ||
          remoteControlHostListSupported(options.secureFiles)
        ? secureFileIo(options.secureFiles, options.os)
        : NO_LIST_IO;
  let cached: File | null = null;
  let tail: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task, task);
    tail = run.catch(() => undefined);
    return run;
  };
  const load = async (): Promise<File> => {
    if (cached !== null) return cached;
    let raw: string | null;
    try {
      raw = await io.read(path);
    } catch {
      throw remoteControlHostStoreUnavailable();
    }
    if (raw === null) return kept.empty;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw remoteControlHostStoreUnavailable();
    }
    const file = kept.check(parsed);
    if (file === null) throw remoteControlHostStoreUnavailable();
    cached = file;
    return file;
  };
  const save = async (file: File): Promise<void> => {
    const checked = kept.check(file);
    if (checked === null) throw remoteControlHostStoreUnavailable();
    try {
      await io.write(path, `${JSON.stringify(checked, null, 2)}\n`);
    } catch (error) {
      if (error instanceof RemoteControlHostListUnflushedError) {
        cached = checked;
        throw remoteControlHostOutcomeUnknown();
      }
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
