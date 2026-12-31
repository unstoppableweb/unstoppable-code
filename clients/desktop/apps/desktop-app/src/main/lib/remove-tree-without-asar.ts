import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import type { RmOptions } from 'node:fs';
import { lstat, readdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';

const nodeFs = { lstat, readdir, rm };

type AsarFreeFs = typeof nodeFs;

let originalFs: AsarFreeFs | null = null;

function isAsarFreeFs(value: unknown): value is AsarFreeFs {
  return (
    typeof value === 'object' &&
    value !== null &&
    'lstat' in value &&
    typeof value.lstat === 'function' &&
    'readdir' in value &&
    typeof value.readdir === 'function' &&
    'rm' in value &&
    typeof value.rm === 'function'
  );
}

function loadOriginalFs(): AsarFreeFs {
  if (!originalFs) {
    const loaded: unknown = createRequire(__filename)('original-fs');
    if (
      typeof loaded !== 'object' ||
      loaded === null ||
      !('promises' in loaded) ||
      !isAsarFreeFs(loaded.promises)
    ) {
      throw new Error('Electron original-fs is unavailable.');
    }
    originalFs = loaded.promises;
  }
  return originalFs;
}

export function fsWithoutAsar(): AsarFreeFs {
  if (process.versions.electron && !process.noAsar) {
    return loadOriginalFs();
  }
  return nodeFs;
}

const TRANSIENT_CODES: ReadonlySet<string> = new Set([
  'EBUSY',
  'ENOTEMPTY',
  'ETXTBSY',
]);

const PERMANENT_FAILURES: ReadonlyMap<string, string> = new Map([
  ['EACCES', 'permission denied'],
  ['EPERM', 'permission denied'],
  ['EROFS', 'read-only filesystem'],
  ['EXDEV', 'cross-device operation'],
]);

const DEFAULT_RETRY_DELAY_MS = 100;

export class RemoveTreePermanentError extends Error {
  readonly code: string;

  constructor(message: string, code: string, cause: unknown) {
    super(message);
    this.name = 'RemoveTreePermanentError';
    this.code = code;
    Object.defineProperty(this, 'cause', { value: cause, configurable: true });
  }
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return undefined;
  }
  return typeof error.code === 'string' ? error.code : undefined;
}

function causeMessage(error: unknown): string {
  return typeof error === 'object' &&
    error !== null &&
    'message' in error &&
    typeof error.message === 'string'
    ? error.message
    : String(error);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function removeOnLinux(
  remove: AsarFreeFs['rm'],
  path: string,
  options: RmOptions | undefined,
): Promise<void> {
  const maxRetries = options?.maxRetries ?? 0;
  if (!Number.isSafeInteger(maxRetries) || maxRetries < 0) {
    throw new RangeError('maxRetries must be a finite nonnegative integer.');
  }
  const retryDelay = Math.max(0, options?.retryDelay ?? DEFAULT_RETRY_DELAY_MS);
  const attemptOptions: RmOptions = { ...options, maxRetries: 0 };
  for (let attempt = 0; ; attempt += 1) {
    try {
      await remove(path, attemptOptions);
      return;
    } catch (error) {
      const code = errorCode(error);
      const meaning =
        code === undefined ? undefined : PERMANENT_FAILURES.get(code);
      if (code !== undefined && meaning !== undefined) {
        throw new RemoveTreePermanentError(
          `Could not remove ${path}: ${meaning} (${code}): ${causeMessage(error)}`,
          code,
          error,
        );
      }
      if (
        code === undefined ||
        !TRANSIENT_CODES.has(code) ||
        attempt >= maxRetries
      ) {
        throw error;
      }
      await sleep(retryDelay * (attempt + 1));
    }
  }
}

export async function removeTreeWithoutAsar(
  path: string,
  options?: RmOptions,
): Promise<void> {
  const { rm: remove } = fsWithoutAsar();
  if (hostOperatingSystem() === 'linux') {
    await removeOnLinux(remove, path, options);
    return;
  }
  await remove(path, options);
}
