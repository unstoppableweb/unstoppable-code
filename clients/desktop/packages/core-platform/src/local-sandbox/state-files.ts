import { randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readlink,
  realpath,
  rename,
  unlink,
} from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { StorageOutcomeUnknownError } from '@canopy/core-runtime/storage';
import { flushDirectory } from '../directory-flush';

export class LocalSandboxStateError extends Error {
  constructor(
    readonly code:
      | 'invalid_sandbox_state'
      | 'sandbox_state_unavailable'
      | 'unsafe_sandbox_path'
      | 'sandbox_worktree_required',
    message: string,
    cause?: unknown,
  ) {
    super(message);
    this.name = 'LocalSandboxStateError';
    if (cause !== undefined)
      Object.defineProperty(this, 'cause', { value: cause });
  }
}

function errno(error: unknown): unknown {
  return typeof error === 'object' && error !== null
    ? Reflect.get(error, 'code')
    : undefined;
}

const RENAME_RETRY_DELAYS_MS = [50, 100, 150, 200, 250] as const;

async function renameWithRetry(source: string, target: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(source, target);
      return;
    } catch (error) {
      const wait = RENAME_RETRY_DELAYS_MS[attempt];
      if (
        wait === undefined ||
        !['EPERM', 'EACCES', 'EBUSY'].includes(String(errno(error)))
      )
        throw error;
      await delay(wait);
    }
  }
}

export async function statSandboxPath(
  path: string,
): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if (errno(error) === 'ENOENT') return undefined;
    throw error;
  }
}

export async function canonicalSandboxPath(path: string): Promise<string> {
  return canonicalPath(path, 0);
}

export async function canonicalSandboxProtectedPath(
  path: string,
): Promise<string> {
  return canonicalPath(path, 40);
}

async function canonicalPath(
  path: string,
  remainingLinks: number,
): Promise<string> {
  const absolute = resolve(path);
  try {
    return await realpath(absolute);
  } catch (error) {
    if (errno(error) !== 'ENOENT' || dirname(absolute) === absolute)
      throw error;
    const stat = await statSandboxPath(absolute);
    if (stat) {
      if (!stat.isSymbolicLink()) return realpath(absolute);
      if (remainingLinks === 0) throw error;
      return canonicalPath(
        resolve(dirname(absolute), await readlink(absolute)),
        remainingLinks - 1,
      );
    }
    return join(
      await canonicalPath(dirname(absolute), remainingLinks),
      basename(absolute),
    );
  }
}

async function ensureSandboxDirectory(path: string): Promise<void> {
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if (errno(error) !== 'EEXIST') throw error;
  }
}

export async function sandboxStateFile(
  dataRoot: string,
  parts: readonly string[],
  createParents = false,
): Promise<string> {
  let current = await canonicalSandboxPath(dataRoot);
  for (const [index, part] of parts.entries()) {
    if (!/^[a-z0-9][a-z0-9_.-]*$/i.test(part))
      throw new LocalSandboxStateError(
        'unsafe_sandbox_path',
        'Invalid sandbox storage component.',
      );
    current = join(current, part);
    const file = index === parts.length - 1;
    if (!file && createParents) await ensureSandboxDirectory(current);
    let stat = await statSandboxPath(current);
    for (
      let attempt = 1;
      file &&
      stat?.isFile() &&
      stat.nlink === 0 &&
      attempt < REPLACED_READ_ATTEMPTS;
      attempt += 1
    )
      stat = await statSandboxPath(current);
    if (
      stat &&
      (stat.isSymbolicLink() ||
        (file ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory()))
    )
      throw new LocalSandboxStateError(
        'unsafe_sandbox_path',
        'Sandbox storage is not a regular app data path.',
      );
    if (!file && createParents) await flushDirectory(dirname(current));
  }
  return current;
}

const REPLACED_READ_ATTEMPTS = 5;

export async function readSandboxJson(
  path: string,
  maxBytes: number,
): Promise<unknown> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const file = await open(
        path,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
      );
      try {
        const stat = await file.stat();
        if (
          stat.isFile() &&
          stat.nlink === 0 &&
          attempt < REPLACED_READ_ATTEMPTS
        )
          continue;
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes)
          throw new LocalSandboxStateError(
            'invalid_sandbox_state',
            'Invalid sandbox state file.',
          );
        try {
          const value: unknown = JSON.parse(await file.readFile('utf8'));
          if (value === undefined) throw new Error('Missing JSON value');
          return value;
        } catch (cause) {
          throw new LocalSandboxStateError(
            'invalid_sandbox_state',
            'Could not decode sandbox state.',
            cause,
          );
        }
      } finally {
        await file.close();
      }
    } catch (cause) {
      if (errno(cause) === 'ENOENT') return undefined;
      throw cause;
    }
  }
}

export async function replaceSandboxJson(
  path: string,
  value: unknown,
  maxBytes: number,
): Promise<void> {
  const data = JSON.stringify(value);
  if (Buffer.byteLength(data) > maxBytes)
    throw new LocalSandboxStateError(
      'invalid_sandbox_state',
      'Sandbox state exceeds its size limit.',
    );
  const temporary = join(
    dirname(path),
    `.${basename(path)}.${randomUUID()}.tmp`,
  );
  const handle = await open(temporary, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await renameWithRetry(temporary, path);
  } catch (error) {
    await unlink(temporary).catch((error: unknown) => {
      if (errno(error) !== 'ENOENT') throw error;
    });
    throw error;
  }
  try {
    await flushDirectory(dirname(path));
  } catch (error) {
    throw new StorageOutcomeUnknownError('directory_flush', error);
  }
}

export async function sandboxStateOperation<Result>(
  work: () => Promise<Result>,
): Promise<Result> {
  try {
    return await work();
  } catch (cause) {
    if (cause instanceof LocalSandboxStateError) throw cause;
    throw new LocalSandboxStateError(
      'sandbox_state_unavailable',
      'Could not access local sandbox state.',
      cause,
    );
  }
}
