import { randomUUID } from 'node:crypto';
import { link, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { basename, dirname, join } from 'node:path';
import { workEntryProjectDeletedError } from './registry';

/*
 * The Work Entry registry's cross-process lock (CAN-9912 L6 W5 P0). Every
 * transaction in an existing workspace with the lock port holds the
 * lockfile `.work-entries.json.lock` beside the registry, so Electron main
 * and core-daemon never both write work-entries.json unlocked. Only the
 * creating host can supply a missing directory, and only on its first install.
 */

const LOCK_TIMEOUT_MS = 30_000;
const RETRY_MS = 15;

interface Owner {
  readonly pid: number;
  readonly createdAt: number;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : undefined;
}

function parseOwner(raw: string): Owner | null {
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== 'object' || value === null) return null;
    const pid: unknown = Reflect.get(value, 'pid');
    const createdAt: unknown = Reflect.get(value, 'createdAt');
    return typeof pid === 'number' &&
      Number.isInteger(pid) &&
      pid > 0 &&
      pid <= 0x7fff_ffff &&
      typeof createdAt === 'number'
      ? { pid, createdAt }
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
    // Signal 0 probes existence on Windows too. Access denied or an unknown
    // result cannot prove that the owner exited.
    return errorCode(error) !== 'ESRCH';
  }
}

// Windows reports a delete-pending or briefly shared file (an unlink in
// flight, antivirus) as one of these; they clear on their own.
const TRANSIENT = new Set(['EPERM', 'EBUSY', 'EACCES']);
// Volumes without hard links (exFAT, some network shares).
const NO_LINK = new Set(['EPERM', 'ENOTSUP', 'ENOSYS', 'EXDEV']);

/** The file's text, null when absent, undefined while transiently busy. */
async function readOrNull(path: string): Promise<string | null | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT') return null;
    if (code && TRANSIENT.has(code)) return undefined;
    throw error;
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error('App is closing'));
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error('App is closing'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// Locks of this process whose release kept failing: provably not held, so
// the next taker here removes them instead of waiting on a live owner.
const unreleased = new Map<string, string>();

function releaser(lockPath: string, payload: string): Release {
  return async () => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        // A busy read (undefined) proves nothing about the owner: retry it.
        const observed = await readOrNull(lockPath);
        if (observed !== undefined) {
          if (observed === payload) await unlink(lockPath);
          return;
        }
      } catch (error) {
        const code = errorCode(error);
        if (code === 'ENOENT') return;
        if (!code || !TRANSIENT.has(code)) throw error;
      }
      // The transaction already committed: never report it as failed.
      if (attempt >= 10) return void unreleased.set(lockPath, payload);
      await sleep(RETRY_MS * (attempt + 1));
    }
  };
}

export function workEntryRegistryLockPath(registryPath: string): string {
  return join(dirname(registryPath), `.${basename(registryPath)}.lock`);
}

/**
 * Whether a directory child is the lock, its reclaim lock or a staged owner
 * record, which a workspace purge must keep until the index removal commits.
 */
export function isWorkEntryRegistryLockEntry(
  registryPath: string,
  child: string,
): boolean {
  return child
    .toLowerCase()
    .startsWith(
      basename(workEntryRegistryLockPath(registryPath)).toLowerCase(),
    );
}

type Release = () => Promise<void>;

/**
 * Link a complete owner record into place exclusively, including on Windows
 * (NTFS). No waiter can mistake a paused writer's empty file for a dead lock.
 * A missing parent means the workspace has gone. Never create it here.
 */
async function acquire(
  lockPath: string,
  deadline: number,
  depth = 0,
  signal?: AbortSignal,
): Promise<Release | undefined> {
  if (signal?.aborted) throw new Error('App is closing');
  const token = randomUUID();
  const temp = `${lockPath}-${token}.tmp`;
  const payload = JSON.stringify({
    pid: process.pid,
    token,
    createdAt: Date.now(),
  });
  try {
    await writeFile(temp, payload, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
  try {
    for (;;) {
      if (signal?.aborted) throw new Error('App is closing');
      try {
        await link(temp, lockPath);
        const release = releaser(lockPath, payload);
        if (signal?.aborted) {
          await release();
          throw new Error('App is closing');
        }
        return release;
      } catch (error) {
        if (signal?.aborted) throw new Error('App is closing');
        // The folder existed when we staged the owner. If it disappeared
        // while waiting, never treat this transaction as a first install.
        const code = errorCode(error) ?? '';
        if (NO_LINK.has(code)) {
          // An exclusive create still never displaces a holder; a waiter
          // that reads it half-written cannot parse it, so never reclaims it.
          try {
            await writeFile(lockPath, payload, { flag: 'wx', mode: 0o600 });
            const release = releaser(lockPath, payload);
            if (signal?.aborted) {
              await release();
              throw new Error('App is closing');
            }
            return release;
          } catch (created) {
            if (signal?.aborted) throw new Error('App is closing');
            const again = errorCode(created) ?? '';
            if (again !== 'EEXIST' && !TRANSIENT.has(again)) throw created;
          }
        } else if (code !== 'EEXIST' && !TRANSIENT.has(code)) throw error;
      }
      if (signal?.aborted) throw new Error('App is closing');
      if (performance.now() >= deadline)
        throw new Error('Timed out waiting for the Work Entry registry lock');
      const observed = await readOrNull(lockPath);
      if (signal?.aborted) throw new Error('App is closing');
      if (observed === null) continue;
      if (observed !== undefined && unreleased.get(lockPath) === observed) {
        unreleased.delete(lockPath);
        await unlink(lockPath).catch(() => unreleased.set(lockPath, observed));
        await sleep(RETRY_MS, signal);
        continue;
      }
      const owner = observed === undefined ? null : parseOwner(observed);
      if (depth < 2 && owner && !isProcessAlive(owner.pid)) {
        // Serialize the compare/unlink, including recovery of a crashed
        // reclaimer. Never evict a live reclaimer based on elapsed time.
        const release = await acquire(
          `${lockPath}.reclaim`,
          deadline,
          depth + 1,
          signal,
        );
        if (!release) throw new Error('Work Entry lock directory disappeared');
        try {
          if (signal?.aborted) throw new Error('App is closing');
          if ((await readOrNull(lockPath)) === observed) {
            if (signal?.aborted) throw new Error('App is closing');
            await unlink(lockPath);
          }
        } finally {
          await release();
        }
        continue;
      }
      await sleep(RETRY_MS + Math.floor(Math.random() * RETRY_MS), signal);
    }
  } finally {
    await rm(temp, { force: true }).catch(() => undefined);
  }
}

function acquireRegistryLock(
  path: string,
  signal?: AbortSignal,
): Promise<Release | undefined> {
  return acquire(
    workEntryRegistryLockPath(path),
    performance.now() + LOCK_TIMEOUT_MS,
    0,
    signal,
  );
}

export async function withWorkEntryRegistryLock<T>(
  registryPath: string,
  work: (held: boolean) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) throw new Error('App is closing');
  const release = await acquireRegistryLock(registryPath, signal);
  try {
    if (signal?.aborted) throw new Error('App is closing');
    return await work(!!release);
  } finally {
    await release?.();
  }
}

/**
 * Only the creating host may make a missing folder, and only on an actual
 * install. Reacquire before that first write and refuse if a competing
 * creator already installed a registry while the folder was absent; that
 * transaction then stays refused, so its rollback never removes the peer's
 * registry.
 */
export function workEntryRegistryLockPort(
  registryPath: (workspaceId: string) => string,
  missingFolder: 'install' | 'refuse',
): <T>(
  workspaceId: string,
  work: (
    prepare: (createParent?: () => Promise<void>) => Promise<void>,
  ) => Promise<T>,
) => Promise<T> {
  return async (workspaceId, work) => {
    const path = registryPath(workspaceId);
    let release = await acquireRegistryLock(path);
    let conflict: Error | undefined;
    try {
      return await work(async (createParent) => {
        if (conflict) throw conflict;
        if (release) return;
        if (missingFolder === 'refuse' || !createParent)
          throw workEntryProjectDeletedError(workspaceId);
        await createParent();
        release = await acquireRegistryLock(path);
        if (!release) throw workEntryProjectDeletedError(workspaceId);
        if ((await readOrNull(path)) !== null) {
          conflict = new Error('Work Entry registry changed during creation');
          throw conflict;
        }
      });
    } finally {
      await release?.();
    }
  };
}
