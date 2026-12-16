import { randomUUID } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import {
  mkdir,
  readFile,
  rename,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
  parseDetectedPlansFile,
  type DetectedPlanEntry,
  type DetectedPlanStatus,
  type DetectedPlansFile,
  type DetectedPlansPathResolver,
} from './detected-plans-read';

/*
 * The detected-plans file's writer (CAN-9910). The daemon is its only
 * writer: Electron main keeps only the whole-file removal of a deleted
 * worktree, under the fence's dataCleanup hold. Every read-modify-write in
 * the process runs under this module's lock and replaces the file by atomic
 * rename, so a crash mid-write leaves the previous file whole.
 */

export interface DetectedPlanPatch {
  status?: DetectedPlanStatus;
  bannerSeen?: boolean;
  importedPlanId?: string;
}

/**
 * Run under the file's lock after its read, then again right before each
 * rename attempt (every Windows backoff retry included) and before an empty
 * list's removal: a throw refuses the write, removes its staged temp file
 * and leaves the file as it is, so a write whose call has ended never lands
 * after a newer one. A rename or removal already handed to the filesystem is
 * not recalled.
 */
export type DetectedPlansSaveGuard = () => void;

export interface DetectedPlansWriter {
  /** Whether the scope's file exists now; a write to a missing one creates it. */
  exists(projectId: string, worktreeId: string): Promise<boolean>;
  /**
   * Appends entries, deduplicated by `(sourceRepoId, sourceFilePath)`.
   * Returns the full stored list.
   */
  append(
    projectId: string,
    worktreeId: string,
    entries: readonly DetectedPlanEntry[],
    guard?: DetectedPlansSaveGuard,
  ): Promise<DetectedPlanEntry[]>;
  /** Patches one entry by id; an id the file lacks changes nothing. */
  update(
    projectId: string,
    worktreeId: string,
    entryId: string,
    patch: DetectedPlanPatch,
    guard?: DetectedPlansSaveGuard,
  ): Promise<DetectedPlanEntry[]>;
  /**
   * Removes the file at `path` whole, once it reads and decodes under its
   * lock; `guard` runs before that read and right before the removal. A file
   * that can't be read or decoded refuses the clear and stays as it is.
   * Answers whether there was a file. `path` is one this writer's resolver
   * names, so the clear shares its lock with the scope's writes.
   */
  clear(path: string, guard?: DetectedPlansSaveGuard): Promise<boolean>;
}

function isErrno(error: unknown): error is NodeJS.ErrnoException {
  // Not `instanceof Error`: fs errors can come from another realm.
  return typeof error === 'object' && error !== null && 'code' in error;
}

/**
 * Replaces `to` with `from`. `beforeRetry` runs before every attempt after the
 * first; a throw from it refuses the rename. The host supplies the platform's
 * retry policy (CAN-9910: Windows antivirus and indexers briefly hold a fresh
 * file open, so the daemon retries a sharing violation there through
 * core-platform). Without one the rename runs once.
 */
export type DetectedPlansRename = (
  from: string,
  to: string,
  beforeRetry: () => void,
) => Promise<void>;

const renameOnce: DetectedPlansRename = (from, to) => rename(from, to);

async function writeAtomically(
  path: string,
  content: string,
  guard: DetectedPlansSaveGuard | undefined,
  renameFile: DetectedPlansRename,
): Promise<void> {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true });
  const tempPath = join(directory, `.${basename(path)}.${randomUUID()}.tmp`);
  try {
    await writeFile(tempPath, content, { encoding: 'utf8', mode: 0o600 });
    guard?.();
    await renameFile(tempPath, path, () => guard?.());
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

/** Writes through `resolvePath`, which throws for a scope that has no file. */
export function createDetectedPlansWriter(
  resolvePath: DetectedPlansPathResolver,
  options: { rename?: DetectedPlansRename } = {},
): DetectedPlansWriter {
  const renameFile = options.rename ?? renameOnce;
  const locks = new Map<string, Promise<void>>();

  async function withLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
    const previous = locks.get(path) ?? Promise.resolve();
    let release = (): void => undefined;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    locks.set(path, next);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (locks.get(path) === next) locks.delete(path);
    }
  }

  /**
   * The file, or undefined when there is none. A file that can't be read or
   * decoded refuses the write and stays as it is.
   */
  async function readStrict(
    path: string,
  ): Promise<DetectedPlansFile | undefined> {
    let raw: Buffer;
    try {
      raw = await readFile(path);
    } catch (error) {
      if (isErrno(error) && error.code === 'ENOENT') return undefined;
      throw error;
    }
    if (!isUtf8(raw)) throw new Error('Invalid UTF-8 detected-plan state');
    return parseDetectedPlansFile(raw.toString('utf8'));
  }

  async function readForMutation(path: string): Promise<DetectedPlansFile> {
    return (await readStrict(path)) ?? { version: 1, entries: [] };
  }

  async function save(
    path: string,
    file: DetectedPlansFile,
    guard: DetectedPlansSaveGuard | undefined,
  ): Promise<void> {
    if (file.entries.length === 0) {
      guard?.();
      await rm(path, { force: true });
      return;
    }
    // A complete sibling is installed, so a failed save never leaves a torn
    // file that the display read takes for an empty list.
    await writeAtomically(
      path,
      JSON.stringify(file, null, 2),
      guard,
      renameFile,
    );
  }

  return {
    async exists(projectId, worktreeId) {
      try {
        await readFile(resolvePath(projectId, worktreeId));
        return true;
      } catch (error) {
        if (isErrno(error) && error.code === 'ENOENT') return false;
        // A file that exists but can't be read is not created by a write.
        return true;
      }
    },

    async append(projectId, worktreeId, entries, guard) {
      const path = resolvePath(projectId, worktreeId);
      return withLock(path, async () => {
        const file = await readForMutation(path);
        const existing = new Set(
          file.entries.map((e) => `${e.sourceRepoId}::${e.sourceFilePath}`),
        );
        const next: DetectedPlansFile = {
          version: 1,
          entries: [
            ...file.entries,
            ...entries.filter(
              (e) => !existing.has(`${e.sourceRepoId}::${e.sourceFilePath}`),
            ),
          ],
        };
        guard?.();
        await save(path, next, guard);
        return next.entries;
      });
    },

    async update(projectId, worktreeId, entryId, patch, guard) {
      const path = resolvePath(projectId, worktreeId);
      return withLock(path, async () => {
        const file = await readForMutation(path);
        const next: DetectedPlansFile = {
          version: 1,
          entries: file.entries.map((entry) =>
            entry.id !== entryId
              ? entry
              : {
                  ...entry,
                  ...(patch.status !== undefined && { status: patch.status }),
                  ...(patch.bannerSeen !== undefined && {
                    bannerSeen: patch.bannerSeen,
                  }),
                  ...(patch.importedPlanId !== undefined && {
                    importedPlanId: patch.importedPlanId,
                  }),
                },
          ),
        };
        guard?.();
        await save(path, next, guard);
        return next.entries;
      });
    },

    async clear(path, guard) {
      return withLock(path, async () => {
        guard?.();
        if ((await readStrict(path)) === undefined) return false;
        guard?.();
        await rm(path, { force: true });
        return true;
      });
    },
  };
}
