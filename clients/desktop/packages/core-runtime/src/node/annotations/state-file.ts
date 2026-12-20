import { randomUUID } from 'node:crypto';
import { constants, type BigIntStats, type Stats } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  stat,
  unlink,
  type FileHandle,
} from 'node:fs/promises';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import type { PlatformOperatingSystem } from '../../platform/platform-services';
import {
  type ConfirmedFolders,
  ensureFolderChainDurable,
  type FolderChainPorts,
  folderIdentityOf,
} from '../../storage/folder-chain-durability';
import { StorageOutcomeUnknownError } from '../../storage/outcome-unknown';
import { damagedCopyPath, pruneDamagedCopies } from '../damaged-copies';
import {
  currentRenameRetryExhaustedSeq,
  waitForWindowsRenameRetry,
} from '../rename-replacing';

/*
 * The v1 file-annotations state file of one worktree. Electron main is its
 * only writer: the host resolves the file's path with its canonical helper and
 * owns the one engine that writes it (CAN-4104).
 */

const writeLocks = new Map<string, Promise<void>>();

/** Serializes read-modify-write cycles on one state file in this process. */
export async function withAnnotationStateLock<T>(
  statePath: string,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = writeLocks.get(statePath) ?? Promise.resolve();
  let release = (): void => undefined;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  writeLocks.set(statePath, next);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (writeLocks.get(statePath) === next) {
      writeLocks.delete(statePath);
    }
  }
}

function isMissingFile(error: unknown): boolean {
  // Not `instanceof Error`: fs errors can come from another realm.
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

/** The state file's bytes, or null before the first write. */
export async function readAnnotationStateBytes(
  statePath: string,
): Promise<Buffer | null> {
  try {
    return await readFile(statePath);
  } catch (error) {
    if (isMissingFile(error)) return null;
    throw error;
  }
}

/** The raw state text, or null before the first write. */
export async function readAnnotationStateText(
  statePath: string,
): Promise<string | null> {
  return (await readAnnotationStateBytes(statePath))?.toString('utf8') ?? null;
}

/** Optional host/platform behavior for durable annotation state writes. */
interface AnnotationStateWriteOptions {
  readonly platform?: PlatformOperatingSystem;
  readonly sleep?: (ms: number) => Promise<void>;
}

/**
 * Keeps a copy of a state file's bytes beside it (`<file>.damaged-<ms>`), and
 * only the newest few copies. The bytes are written as they were read, so a
 * file that is not valid UTF-8 is copied exactly. Best effort: answers
 * whether the copy was written, and never throws.
 */
export async function keepDamagedAnnotationStateCopy(
  statePath: string,
  content: Uint8Array,
  dataRoot: string,
  flush?: AnnotationFolderFlush,
  options?: AnnotationStateWriteOptions,
): Promise<boolean> {
  try {
    await writeAnnotationStateText(
      damagedCopyPath(statePath),
      content,
      dataRoot,
      flush,
      options,
    );
  } catch {
    return false;
  }
  await pruneDamagedCopies(statePath);
  return true;
}

async function readRegularFileNoFollow(
  filePath: string,
): Promise<Buffer | undefined> {
  let pre: BigIntStats;
  try {
    pre = await lstat(filePath, { bigint: true });
  } catch {
    return undefined;
  }
  if (!pre.isFile()) return undefined;
  let handle: FileHandle;
  try {
    handle = await open(
      filePath,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
  } catch {
    return undefined;
  }
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile()) return undefined;
    if (
      pre.ino !== BigInt(0) &&
      opened.ino !== BigInt(0) &&
      (opened.dev !== pre.dev || opened.ino !== pre.ino)
    ) {
      return undefined;
    }
    return await handle.readFile();
  } catch {
    return undefined;
  } finally {
    await handle.close();
  }
}

/**
 * Keeps a version 1 state file's bytes beside it (`<file>.v1-<ms>`) before
 * the daemon's first write turns it into version 2: the file is one the owner
 * flip didn't back up. Durable before it resolves; any failure rejects. The
 * damaged-copy cleanup never matches the name.
 */
export async function keepVersionOneAnnotationStateCopy(
  statePath: string,
  content: Uint8Array,
  dataRoot: string,
  flush?: AnnotationFolderFlush,
  options?: AnnotationStateWriteOptions,
): Promise<void> {
  const resolveFlush =
    flush ??
    ((directoryPath: string): Promise<void> =>
      syncDirectory(directoryPath, options?.platform));
  // A retry after a failed upgrade keeps the copy it already made.
  const folder = dirname(statePath);
  const prefix = `${basename(statePath)}.v1-`;
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    if (!entry.name.startsWith(prefix) || !entry.isFile()) continue;
    // A link is never taken for a copy (including on Windows without
    // O_NOFOLLOW), and a named pipe never blocks.
    const kept = await readRegularFileNoFollow(join(folder, entry.name));
    if (kept !== undefined && Buffer.compare(kept, content) === 0) {
      // Its bytes were synced before its rename; its folder entry may not be.
      await resolveFlush(folder);
      return;
    }
  }
  await writeAnnotationStateText(
    `${statePath}.v1-${Date.now()}`,
    content,
    dataRoot,
    flush,
    options,
  );
}

/** A host's folder flush: rejects when the folder's entries may not persist. */
export type AnnotationFolderFlush = (directoryPath: string) => Promise<unknown>;

/**
 * The default folder flush; any open, flush or close failure rejects.
 * Windows `FlushFileBuffers` refuses a read-only handle, so Windows opens
 * directories with `'r+'` (matching `@canopy/core-platform/directory-flush`).
 */
async function syncDirectory(
  directoryPath: string,
  platform?: PlatformOperatingSystem,
): Promise<void> {
  const flags: 'r' | 'r+' = platform === 'win32' ? 'r+' : 'r';
  const handle = await open(directoryPath, flags);
  try {
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
  await handle.close();
}

/** Folders this process confirmed durable (`ensureFolderChainDurable`). */
const confirmedFolders: ConfirmedFolders = new Map();

const folderChainPorts: Omit<FolderChainPorts, 'flush'> = {
  mkdir: (folder) => mkdir(folder, { recursive: true }),
  identity: async (folder) => {
    const stats = await stat(folder, { bigint: true });
    if (!stats.isDirectory()) {
      throw Object.assign(new Error(`ENOTDIR: not a directory, ${folder}`), {
        code: 'ENOTDIR',
      });
    }
    return folderIdentityOf(stats);
  },
  dirname,
};

async function assertPathLinkFreeBelow(
  dataRoot: string,
  targetPath: string,
): Promise<void> {
  const resolvedRoot = resolve(dataRoot);
  const resolvedTarget = resolve(targetPath);
  const rel = relative(resolvedRoot, resolvedTarget);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error('Annotation state path escapes the data root');
  }
  if (rel === '') return;
  let cursor = resolvedRoot;
  for (const segment of rel.split(sep)) {
    cursor = join(cursor, segment);
    let stats: Stats;
    try {
      stats = await lstat(cursor);
    } catch (error) {
      if (isMissingFile(error)) return;
      throw error;
    }
    if (stats.isSymbolicLink()) {
      throw new Error('Annotation state path contains a symbolic link');
    }
  }
}

/**
 * Replaces the state file atomically and durably (CAN-4735). Its folder is
 * made durable up to `dataRoot` first, the complete temporary file is synced
 * before it is renamed over the state file, and the folder is flushed after
 * (POSIX `fsync`; Windows API-level `FlushFileBuffers` over `'r+'`, whose
 * namespace ordering is undocumented by Microsoft). On Windows, transient
 * rename sharing violations (`EPERM`/`EBUSY`/`EACCES`) retry with bounded
 * linear backoff after re-verifying symlink confinement and the staged file's
 * identity. A flush that fails after the rename rejects with
 * `StorageOutcomeUnknownError`: the new content is visible, but either
 * version may remain after a crash. All async.
 */
export async function writeAnnotationStateText(
  statePath: string,
  content: string | Uint8Array,
  dataRoot: string,
  flush?: AnnotationFolderFlush,
  options?: AnnotationStateWriteOptions,
): Promise<void> {
  const effectiveFlush: AnnotationFolderFlush =
    flush ??
    ((directoryPath: string): Promise<void> =>
      syncDirectory(directoryPath, options?.platform));
  const directory = dirname(statePath);
  const ports: FolderChainPorts = {
    ...folderChainPorts,
    flush: effectiveFlush,
  };
  await ensureFolderChainDurable([resolve(directory)], ports, {
    dataRoot: resolve(dataRoot),
    confirmed: confirmedFolders,
  });
  const tempPath = join(directory, `.file-annotations-${randomUUID()}.tmp`);
  let installed = false;
  try {
    let stagedIdentity: { readonly dev: bigint; readonly ino: bigint };
    const handle = await open(tempPath, 'wx');
    try {
      await handle.writeFile(content, 'utf8');
      await handle.sync();
      const stats = await handle.stat({ bigint: true });
      stagedIdentity = { dev: stats.dev, ino: stats.ino };
    } finally {
      await handle.close();
    }
    const retryOptions = {
      platform: options?.platform ?? null,
      ...(options?.sleep ? { sleep: options.sleep } : {}),
    };
    for (let attempt = 1; ; attempt += 1) {
      await assertPathLinkFreeBelow(dataRoot, statePath);
      const stagingStats = await lstat(tempPath, { bigint: true });
      if (
        stagingStats.isSymbolicLink() ||
        !stagingStats.isFile() ||
        (stagedIdentity.ino !== BigInt(0) &&
          stagingStats.ino !== BigInt(0) &&
          (stagingStats.dev !== stagedIdentity.dev ||
            stagingStats.ino !== stagedIdentity.ino))
      ) {
        throw new Error(
          'Annotation staging file identity changed before rename',
        );
      }
      const beforeSeq = currentRenameRetryExhaustedSeq();
      try {
        await rename(tempPath, statePath);
        installed = true;
        break;
      } catch (error) {
        if (
          !(await waitForWindowsRenameRetry(
            error,
            attempt,
            retryOptions,
            beforeSeq,
          ))
        ) {
          throw error;
        }
      }
    }
  } catch (error) {
    if (!installed) {
      try {
        await assertPathLinkFreeBelow(dataRoot, directory);
        await unlink(tempPath);
      } catch {
        // Ignore cleanup failure or a parent replaced by a symlink.
      }
    }
    throw error;
  }
  try {
    await effectiveFlush(directory);
  } catch (cause) {
    throw new StorageOutcomeUnknownError(
      'directory_flush',
      cause,
      'file_annotations',
    );
  }
}
