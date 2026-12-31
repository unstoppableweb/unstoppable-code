import { renameWithRetry } from './rename-with-retry';
import {
  admitStorageWrite,
  type StorageAdmissionTarget,
} from './storage-admission';
import {
  admittedStorageRowForSyncWrite,
  admittedStorageRowForWrite,
  isAdmittedStorageCandidate,
  OWNERSHIP_OVERRIDE_NAMESPACE,
  type AdmittedStorageNamespace,
  type AdmittedWriterTarget,
} from './admitted-storage-paths';
import {
  assertAdmittedWriter,
  assertStorageWriteAllowed,
  ensureFolderChainDurable,
  folderIdentityOf,
  STORAGE_OWNERSHIP,
  StorageOutcomeUnknownError,
  StorageWriteRefusedError,
  type ConfirmedFolders,
  type FolderChainPorts,
  type FolderIdentity,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  flushDirectory,
  flushDirectorySync,
} from '@canopy/core-platform/directory-flush';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { ensureW5RootPresence } from '../w5-root-presence';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  fchmodSync,
  fsyncSync,
  openSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import {
  type FileHandle,
  chmod,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  stat,
  unlink,
} from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

export { renameWithRetry };
export type { AdmittedWriterTarget };

export interface AtomicFileWriteOptions {
  encoding?: BufferEncoding;
  mode?: number;
  overwrite?: boolean;
  linkFallback?: 'locked-rename';
  durable?: boolean;
  beforeInstall?: (temporaryPath: string) => Promise<void>;
  storage?: StorageAdmissionTarget;
  admittedWriter?: AdmittedWriterTarget;
}

export type AtomicFileStorage = NonNullable<AtomicFileWriteOptions['storage']>;

export async function syncDirectory(directoryPath: string): Promise<void> {
  await flushDirectory(directoryPath);
}

export async function syncTreeDurably(root: string): Promise<void> {
  const flushTree = async (target: string): Promise<void> => {
    const info = await lstat(target);
    if (info.isDirectory()) {
      for (const name of await readdir(target)) {
        await flushTree(join(target, name));
      }
      await flushDirectory(target);
    } else if (info.isFile()) {
      await flushFile(target, info.mode);
    }
  };
  await flushTree(root);
  await flushDirectory(dirname(resolve(root)));
}

async function flushFile(target: string, mode: number): Promise<void> {
  const windows = hostOperatingSystem() === 'win32';
  const readOnly = windows && (mode & 0o200) === 0;
  const original = mode & 0o7777;
  if (readOnly) await chmod(target, original | 0o200);
  let handle: FileHandle;
  try {
    handle = await open(target, windows ? 'r+' : 'r');
  } catch (error) {
    if (readOnly) await chmod(target, original);
    throw error;
  }
  try {
    if (readOnly) await chmod(target, original);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

const confirmedFolders: ConfirmedFolders = new Map();

async function folderIdentity(folder: string): Promise<FolderIdentity> {
  const stats = await stat(folder, { bigint: true });
  if (!stats.isDirectory()) {
    throw Object.assign(new Error(`ENOTDIR: not a directory, ${folder}`), {
      code: 'ENOTDIR',
    });
  }
  return folderIdentityOf(stats);
}

const folderChainPorts: FolderChainPorts = {
  mkdir: (folder) => mkdir(folder, { recursive: true }),
  identity: folderIdentity,
  dirname,
  flush: flushDirectory,
};

export function createDirectoryDurably(
  directoryPath: string,
  options: { readonly dataRoot: string },
): Promise<void> {
  const target = resolve(directoryPath);
  const dataRoot = resolve(options.dataRoot);
  const run = directoryCreation.then(() =>
    ensureFolderChainDurable([target], folderChainPorts, {
      dataRoot,
      confirmed: confirmedFolders,
    }),
  );
  directoryCreation = run.catch(() => undefined);
  return run;
}

let directoryCreation: Promise<void> = Promise.resolve();

function assertAdmittedRow(
  row: AdmittedStorageNamespace | undefined,
  admitted: AdmittedWriterTarget | undefined,
  declaredWriter: string,
): void {
  if (row !== undefined && row !== admitted?.namespace) {
    throw new StorageWriteRefusedError(
      row,
      declaredWriter,
      'unadmitted_writer',
    );
  }
}

function admittedOwnership(
  admitted: AdmittedWriterTarget,
): readonly StorageOwnershipRow[] {
  if (admitted.ownership === undefined) return STORAGE_OWNERSHIP;
  if (admitted.namespace !== OWNERSHIP_OVERRIDE_NAMESPACE)
    throw new StorageWriteRefusedError(
      admitted.namespace,
      admitted.writer,
      'unadmitted_writer',
    );
  return admitted.ownership;
}

function outcomeUnknown(
  error: unknown,
  admitted: AdmittedWriterTarget | undefined,
): StorageOutcomeUnknownError {
  return new StorageOutcomeUnknownError(
    'directory_flush',
    error,
    admitted?.namespace,
  );
}

function temporarySiblingPath(targetPath: string): string {
  return join(
    dirname(targetPath),
    `.${basename(targetPath)}.${process.pid}.${randomUUID()}.tmp`,
  );
}

export type AtomicFileWriteSyncOptions = Pick<
  AtomicFileWriteOptions,
  'encoding' | 'mode' | 'durable' | 'admittedWriter'
>;

const RENAME_SYNC_RETRY_DELAYS_MS = [10, 20, 40, 80] as const;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function renameWithRetrySync(source: string, target: string): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(source, target);
      return;
    } catch (error) {
      const code: unknown =
        error !== null && typeof error === 'object'
          ? Reflect.get(error, 'code')
          : undefined;
      const delay = RENAME_SYNC_RETRY_DELAYS_MS[attempt];
      if (
        delay === undefined ||
        !['EPERM', 'EACCES', 'EBUSY'].includes(String(code))
      ) {
        throw error;
      }
      sleepSync(delay);
    }
  }
}

export function writeFileAtomicallySync(
  targetPath: string,
  data: string | Uint8Array,
  options?: AtomicFileWriteSyncOptions,
): void {
  assertAdmittedRow(
    admittedStorageRowForSyncWrite(targetPath, realpathSync.native),
    options?.admittedWriter,
    'undeclared',
  );
  const admitted = options?.admittedWriter;
  if (admitted) {
    assertAdmittedWriter(
      admitted.namespace,
      admitted.writer,
      admitted.module,
      admittedOwnership(admitted),
      hostOperatingSystem(),
    );
  }
  const tempPath = temporarySiblingPath(targetPath);
  let installed = false;
  try {
    const fd = openSync(tempPath, 'wx', options?.mode);
    try {
      writeFileSync(fd, data, { encoding: options?.encoding });
      if (options?.mode !== undefined) {
        try {
          fchmodSync(fd, options.mode);
        } catch {}
      }
      if (options?.durable === true) fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameWithRetrySync(tempPath, targetPath);
    installed = true;
  } finally {
    if (!installed) {
      try {
        unlinkSync(tempPath);
      } catch {}
    }
  }
  if (options?.durable !== true) return;
  try {
    flushDirectorySync(dirname(targetPath));
  } catch (error) {
    throw outcomeUnknown(error, undefined);
  }
}

export async function writeFileAtomically(
  targetPath: string,
  data: string | Uint8Array,
  options?: AtomicFileWriteOptions,
): Promise<void> {
  const storage = options?.storage;
  const admitted = options?.admittedWriter;
  if (storage && admitted) {
    throw new TypeError('A write is either a W5 write or an admitted write');
  }
  if (isAdmittedStorageCandidate(targetPath)) {
    assertAdmittedRow(
      await admittedStorageRowForWrite(targetPath),
      admitted,
      storage?.writer ?? 'undeclared',
    );
  }
  if (admitted) {
    assertAdmittedWriter(
      admitted.namespace,
      admitted.writer,
      admitted.module,
      admittedOwnership(admitted),
      hostOperatingSystem(),
    );
    return installFile(targetPath, data, options);
  }
  if (!storage) return installFile(targetPath, data, options);
  assertStorageWriteAllowed(
    storage.namespace,
    storage.writer,
    STORAGE_OWNERSHIP,
    hostOperatingSystem(),
  );
  return admitStorageWrite(storage, async () => {
    if (storage.writer === 'desktop_cli') await ensureW5RootPresence();
    return installFile(targetPath, data, options);
  });
}

function unsupportedLink(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('code' in error)) return false;
  const { code } = error;
  if (
    code === 'ENOTSUP' ||
    code === 'EOPNOTSUPP' ||
    code === 'ENOSYS' ||
    code === 'EXDEV' ||
    code === 'EMLINK'
  )
    return true;
  return hostOperatingSystem() === 'win32'
    ? code === 'EISDIR' || code === 'EINVAL'
    : code === 'EPERM';
}

async function installNewFile(
  tempPath: string,
  targetPath: string,
  options: AtomicFileWriteOptions,
): Promise<void> {
  try {
    await link(tempPath, targetPath);
  } catch (error) {
    if (options.linkFallback !== 'locked-rename' || !unsupportedLink(error))
      throw error;
    const beforeAttempt = async (): Promise<void> => {
      await options.beforeInstall?.(tempPath);
      try {
        await lstat(targetPath);
      } catch (lookupError) {
        if (
          lookupError &&
          typeof lookupError === 'object' &&
          'code' in lookupError &&
          lookupError.code === 'ENOENT'
        )
          return;
        throw lookupError;
      }
      throw Object.assign(new Error('Destination already exists'), {
        code: 'EEXIST',
        path: targetPath,
      });
    };
    await beforeAttempt();
    await renameWithRetry(tempPath, targetPath, { beforeRetry: beforeAttempt });
    return;
  }
  await unlink(tempPath).catch(() => undefined);
}

async function installFile(
  targetPath: string,
  data: string | Uint8Array,
  options?: AtomicFileWriteOptions,
): Promise<void> {
  const tempPath = temporarySiblingPath(targetPath);
  let installed = false;
  let handle: Awaited<ReturnType<typeof open>> | null = null;

  try {
    handle = await open(tempPath, 'wx', options?.mode);
    try {
      await handle.writeFile(data, options?.encoding);
      if (options?.mode !== undefined) {
        await handle.chmod(options.mode).catch(() => undefined);
      }
      if (options?.durable === true) await handle.sync();
    } finally {
      await handle.close();
      handle = null;
    }
    await options?.beforeInstall?.(tempPath);
    if (options?.overwrite === false) {
      await installNewFile(tempPath, targetPath, options);
    } else {
      await renameWithRetry(tempPath, targetPath, {
        ...(options?.beforeInstall && {
          beforeRetry: async (): Promise<void> => {
            await options.beforeInstall?.(tempPath);
          },
        }),
      });
    }
    installed = true;
  } finally {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    if (!installed) {
      await unlink(tempPath).catch(() => undefined);
    }
  }
  if (options?.durable !== true) return;
  try {
    await flushDirectory(dirname(targetPath));
  } catch (error) {
    throw outcomeUnknown(error, options.admittedWriter);
  }
}
