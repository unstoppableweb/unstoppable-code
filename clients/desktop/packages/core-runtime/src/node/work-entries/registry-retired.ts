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

const RETIRED_FILE_NAME = '.work-entries.retired';
const RETRY_MS = 15;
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
    return errorCode(error) !== 'ESRCH';
  }
}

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

export function isWorkEntryRegistryRetiredEntry(child: string): boolean {
  return child.toLowerCase() === RETIRED_FILE_NAME;
}

export async function isWorkEntryRegistryRetired(
  registryPath: string,
): Promise<boolean> {
  const raw = await readMarker(workEntryRegistryRetiredPath(registryPath));
  if (raw === null) return false;
  const pid = ownerPid(raw);
  if (pid === null) return true;
  return pid !== process.pid && isProcessAlive(pid);
}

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
      await renameReplacing(temp, target, publish);
    } finally {
      await rm(temp, { force: true }).catch(() => undefined);
    }
  });
}

export type RetiredMarkerRemoveOptions = Pick<
  RenameReplacingOptions,
  'platform' | 'sleep'
> & {
  readonly remove?: (path: string) => Promise<void>;
  readonly signal?: AbortSignal;
  readonly strict?: boolean;
};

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
