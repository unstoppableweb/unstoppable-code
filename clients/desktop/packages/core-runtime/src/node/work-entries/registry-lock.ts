import { randomUUID } from 'node:crypto';
import { link, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { basename, dirname, join } from 'node:path';
import { workEntryProjectDeletedError } from './registry';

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
    return errorCode(error) !== 'ESRCH';
  }
}

const TRANSIENT = new Set(['EPERM', 'EBUSY', 'EACCES']);
const NO_LINK = new Set(['EPERM', 'ENOTSUP', 'ENOSYS', 'EXDEV']);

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

const unreleased = new Map<string, string>();

function releaser(lockPath: string, payload: string): Release {
  return async () => {
    for (let attempt = 0; ; attempt += 1) {
      try {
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
      if (attempt >= 10) return void unreleased.set(lockPath, payload);
      await sleep(RETRY_MS * (attempt + 1));
    }
  };
}

export function workEntryRegistryLockPath(registryPath: string): string {
  return join(dirname(registryPath), `.${basename(registryPath)}.lock`);
}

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
        const code = errorCode(error) ?? '';
        if (NO_LINK.has(code)) {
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
