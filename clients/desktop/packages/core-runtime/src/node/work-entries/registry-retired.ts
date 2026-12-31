import { randomUUID } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  renameReplacing,
  waitForWindowsRenameRetry,
  type RenameReplacingOptions,
} from '../rename-replacing';
import { workEntryProjectDeletedError } from './registry';
import {
  withWorkEntryRegistryLock,
  workEntryRegistryLockPort,
} from './registry-lock';

/*
 * Workspace deletion's durable fence (CAN-9912 L6 W5). Deletion takes the
 * registry lock to leave `.work-entries.retired` beside the registry, so a
 * transaction in another process either commits before the marker or sees it
 * and refuses. The marker names its writer, so it lapses with that process.
 */

const RETIRED_FILE_NAME = '.work-entries.retired';
const RETRY_MS = 15;
// Windows reports a delete-pending or briefly shared file as one of these.
const TRANSIENT = new Set(['EPERM', 'EBUSY', 'EACCES']);

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : undefined;
}

function ownerPid(raw: string): number | null {
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== 'object' || value === null) return null;
    const pid: unknown = Reflect.get(value, 'pid');
    return typeof pid === 'number' &&
      Number.isInteger(pid) &&
      pid > 0 &&
      pid <= 0x7fff_ffff
      ? pid
      : null;
  } catch {
    return null;
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Access denied or an unknown result cannot prove the owner exited.
    return errorCode(error) !== 'ESRCH';
  }
}

/** The marker's text or null when absent; a marker that stays busy throws. */
async function readMarker(path: string): Promise<string | null> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await readFile(path, 'utf8');
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') return null;
      if (!code || !TRANSIENT.has(code) || attempt >= 10) throw error;
    }
    await new Promise((resolve) =>
      setTimeout(resolve, RETRY_MS * (attempt + 1)),
    );
  }
}

export function workEntryRegistryRetiredPath(registryPath: string): string {
  return join(dirname(registryPath), RETIRED_FILE_NAME);
}

/**
 * Whether a directory child is the retired marker, which a workspace purge
 * must keep until the index removal commits.
 */
export function isWorkEntryRegistryRetiredEntry(child: string): boolean {
  return child.toLowerCase() === RETIRED_FILE_NAME;
}

/**
 * Whether another live process retired the registry's workspace. This
 * process's own marker answers false: its in-memory fence already refuses.
 * An unparsable marker fails closed.
 */
export async function isWorkEntryRegistryRetired(
  registryPath: string,
): Promise<boolean> {
  const raw = await readMarker(workEntryRegistryRetiredPath(registryPath));
  if (raw === null) return false;
  const pid = ownerPid(raw);
  if (pid === null) return true;
  return pid !== process.pid && isProcessAlive(pid);
}

/**
 * Writes the retired marker under the lock, after every transaction already
 * holding it. A missing folder has no registry to fence: nothing is written.
 */
export function markWorkEntryRegistryRetired(
  registryPath: string,
  publish: RenameReplacingOptions,
): Promise<void> {
  return withWorkEntryRegistryLock(registryPath, async (held) => {
    if (!held) return;
    if (await isWorkEntryRegistryRetired(registryPath))
      throw new Error('Work Entry registry is already retired');
    const target = workEntryRegistryRetiredPath(registryPath);
    const temp = `${target}-${randomUUID()}.tmp`;
    try {
      await writeFile(
        temp,
        JSON.stringify({ pid: process.pid, createdAt: Date.now() }),
        { flag: 'wx', mode: 0o600 },
      );
      // A Windows scanner or indexer may briefly hold either file.
      await renameReplacing(temp, target, publish);
    } finally {
      await rm(temp, { force: true }).catch(() => undefined);
    }
  });
}

/**
 * How the marker's removal retries; tests inject `remove` and `sleep`. The
 * caller passes the host platform (platform boundary: no reads here).
 */
export type RetiredMarkerRemoveOptions = Pick<
  RenameReplacingOptions,
  'platform' | 'sleep'
> & {
  readonly remove?: (path: string) => Promise<void>;
  /** Aborted when teardown's drain bound expires: fences lock/unlink writes. */
  readonly signal?: AbortSignal;
  /**
   * When true, refuse silently resolving if the directory disappeared or a
   * foreign/malformed retired fence remains in place.
   */
  readonly strict?: boolean;
};

/**
 * Removes this process's (or a dead process's) retired marker under the lock:
 * a rolled-back deletion, or the folder stage after the index removal commits.
 * A Windows sharing hold is retried as the publish's rename is.
 */
export function clearWorkEntryRegistryRetired(
  registryPath: string,
  options: RetiredMarkerRemoveOptions,
): Promise<void> {
  if (options.signal?.aborted)
    return Promise.reject(new Error('App is closing'));
  const remove =
    options.remove ??
    ((path: string): Promise<void> => rm(path, { force: true }));
  return withWorkEntryRegistryLock(
    registryPath,
    async (held) => {
      if (options.signal?.aborted) throw new Error('App is closing');
      if (!held) {
        if (options.strict === true)
          throw new Error('Work Entry registry directory is unavailable');
        return;
      }
      if (await isWorkEntryRegistryRetired(registryPath)) {
        if (options.strict === true)
          throw new Error(
            'Work Entry registry remains retired by another process',
          );
        return;
      }
      const target = workEntryRegistryRetiredPath(registryPath);
      for (let attempt = 1; ; attempt += 1) {
        if (options.signal?.aborted) throw new Error('App is closing');
        try {
          await remove(target);
          return;
        } catch (error) {
          if (options.signal?.aborted) throw new Error('App is closing');
          if (!(await waitForWindowsRenameRetry(error, attempt, options)))
            throw error;
        }
      }
    },
    options.signal,
  );
}

/**
 * The registry lock port that also refuses, once the lock is held, a
 * workspace another live process retired. Every write rechecks after
 * `prepare`, so a retry after a refused first install cannot skip the fence.
 */
export function workEntryRegistryFencedLockPort(
  registryPath: (workspaceId: string) => string,
  missingFolder: 'install' | 'refuse',
): ReturnType<typeof workEntryRegistryLockPort> {
  const lock = workEntryRegistryLockPort(registryPath, missingFolder);
  return (workspaceId, work) => {
    const path = registryPath(workspaceId);
    const assertLive = async (): Promise<void> => {
      if (await isWorkEntryRegistryRetired(path))
        throw workEntryProjectDeletedError(workspaceId);
    };
    return lock(workspaceId, async (prepare) => {
      await assertLive();
      return work(async (createParent) => {
        await prepare(createParent);
        await assertLive();
      });
    });
  };
}
