import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  open,
  realpath,
  rename,
  unlink,
} from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import type { PlatformOperatingSystem } from '../../platform/platform-services';
import {
  CORE_CONFIG_ENVIRONMENT_BASE64_PATTERN,
  CORE_CONFIG_ENVIRONMENT_FILE_MAX_BYTES,
  type ConfigEnvironmentSaveParams,
  type ConfigEnvironmentSaveResult,
  type CoreConfigPersistedEnvironmentFile,
} from '@canopy/protocol/canopy-core';

// ---------------------------------------------------------------------------
// The sole writer of `<secure>/environments.json` (CAN-9905), served by
// core-daemon through `core.config.environment.save`.
//
// Electron `safeStorage` keys never leave Electron main: main prepares the
// version-2 payload (`encryptedVariables` base64 ciphertext when OS encryption
// is available, or `plaintextVariables` under Electron's native-unavailable
// exception) and passes the SHA-256 generation of `<secure>/environments.json`
// it read (`null` when absent). This store serializes every write, checks the
// generation before writing, installs `<secure>/environments.json` atomically
// (0700 dir, 0600 temp file, fsync, rename with Windows retry, directory
// flush), and optionally removes `<data>/environments.json` after a legacy
// migration commits. Error messages never carry values, ciphertext, paths, or
// generation hashes.
// ---------------------------------------------------------------------------

export const ENVIRONMENT_CONFIG_FILE_NAME = 'environments.json';

const ENVIRONMENT_CONFIG_DIR_MODE = 0o700;
const ENVIRONMENT_CONFIG_FILE_MODE = 0o600;
const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RENAME_ATTEMPTS = 5;

const REPORTED_ERROR_CODES = new Set([
  'EACCES',
  'EPERM',
  'EIO',
  'EMFILE',
  'ENFILE',
  'EISDIR',
  'ENOTDIR',
  'EBUSY',
  'EAGAIN',
  'ELOOP',
  'ENAMETOOLONG',
  'EROFS',
  'ENOSPC',
  'EEXIST',
  'EXDEV',
  'ETIMEDOUT',
  'ESTALE',
  'ENOENT',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorCode(error: unknown): string | undefined {
  const code = isRecord(error) ? error.code : undefined;
  return typeof code === 'string' ? code : undefined;
}

function reportedErrorCode(error: unknown): string {
  const code = errorCode(error);
  return code !== undefined && REPORTED_ERROR_CODES.has(code)
    ? code
    : 'UNKNOWN';
}

export function hashEnvironmentConfigBytes(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Canonical SHA-256 hex identity of a secure storage directory, normalized
 * without exposing the host path on the wire. Walks up to the nearest existing
 * ancestor for `realpath` so symlinked parents (e.g. `/var` -> `/private/var`
 * on macOS) match identically even before `<secure>` has been created.
 */
export async function hashCanonicalSecureStorageDir(
  directoryPath: string,
  options?: { readonly os?: PlatformOperatingSystem },
): Promise<string> {
  const resolved = resolve(directoryPath);
  const trailing: string[] = [];
  let current = resolved;
  let canonical = resolved;
  for (;;) {
    try {
      const real = await realpath(current);
      canonical =
        trailing.length === 0 ? real : join(real, ...trailing.reverse());
      break;
    } catch {
      const parent = dirname(current);
      if (parent === current) {
        canonical = resolved;
        break;
      }
      trailing.push(basename(current));
      current = parent;
    }
  }
  const normalized =
    options?.os === 'win32' ? canonical.toLowerCase() : canonical;
  return createHash('sha256').update(normalized, 'utf8').digest('hex');
}

/** `<secure>/environments.json` changed since the caller read it. */
export class EnvironmentConfigStoreConflictError extends Error {
  constructor() {
    super(
      'The environment configuration changed since it was read. Reload and try saving again.',
    );
    this.name = 'EnvironmentConfigStoreConflictError';
  }
}

/** The serialized file exceeds the maximum byte bound. */
export class EnvironmentConfigStoreTooLargeError extends Error {
  constructor(
    message = 'The environment configuration exceeds the size limit.',
  ) {
    super(message);
    this.name = 'EnvironmentConfigStoreTooLargeError';
  }
}

/** The persisted environment payload fails encoding validation. */
export class EnvironmentConfigStoreInvalidArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EnvironmentConfigStoreInvalidArgumentError';
  }
}

/** `<secure>/environments.json` could not be read, written, or flushed safely. */
export class EnvironmentConfigStoreUnavailableError extends Error {
  constructor(
    readonly code: string,
    readonly stage: 'read' | 'write' | 'flush',
  ) {
    super(
      stage === 'read'
        ? `The environment configuration could not be read (${code}).`
        : stage === 'flush'
          ? `The environment configuration was written, but durability could not be confirmed (${code}).`
          : `The environment configuration could not be saved (${code}).`,
    );
    this.name = 'EnvironmentConfigStoreUnavailableError';
  }
}

/** The save was cancelled before `<secure>/environments.json` was installed. */
export class EnvironmentConfigStoreCancelledError extends Error {
  constructor() {
    super(
      'The environment configuration save was cancelled before it was written.',
    );
    this.name = 'EnvironmentConfigStoreCancelledError';
  }
}

/** The save passed its deadline before `<secure>/environments.json` was installed. */
export class EnvironmentConfigStoreDeadlineExceededError extends Error {
  constructor() {
    super(
      'The environment configuration save ran out of time before it was written.',
    );
    this.name = 'EnvironmentConfigStoreDeadlineExceededError';
  }
}

/** Caller cancellation or deadline forwarded from the daemon handler context. */
export interface EnvironmentConfigSaveCallEnd {
  readonly signal?: AbortSignal;
  readonly deadlineAt?: string;
}

function assertNotEnded(
  callEnd: EnvironmentConfigSaveCallEnd | undefined,
): void {
  if (!callEnd) return;
  if (callEnd.signal?.aborted) {
    throw new EnvironmentConfigStoreCancelledError();
  }
  if (callEnd.deadlineAt !== undefined) {
    const deadlineMs = Date.parse(callEnd.deadlineAt);
    if (!Number.isNaN(deadlineMs) && Date.now() >= deadlineMs) {
      throw new EnvironmentConfigStoreDeadlineExceededError();
    }
  }
}

/** The host platform's folder flush (`@canopy/core-platform/directory-flush`). */
export interface EnvironmentConfigStorePlatform {
  flushDirectory(directory: string): Promise<unknown>;
  /** Host OS supplied through PlatformServices so store code stays platform-neutral. */
  readonly os?: PlatformOperatingSystem;
  /** Test seam for deterministic Windows sharing-violation rename retries. */
  renameFile?: (from: string, to: string) => Promise<void>;
  /** Test seam for retry backoff delay in milliseconds (default 20). */
  retryDelayMs?: number;
}

async function chmodIfSupported(path: string, mode: number): Promise<void> {
  try {
    await chmod(path, mode);
  } catch {
    // chmod may be unsupported or partially mapped on some packaged targets.
  }
}

async function renameWithRetry(
  from: string,
  to: string,
  renameFile: (from: string, to: string) => Promise<void>,
  retryDelayMs: number,
  callEnd: EnvironmentConfigSaveCallEnd | undefined,
): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    assertNotEnded(callEnd);
    try {
      await renameFile(from, to);
      return;
    } catch (error) {
      const code = errorCode(error);
      if (
        attempt >= RENAME_ATTEMPTS ||
        code === undefined ||
        !RENAME_RETRY_CODES.has(code)
      )
        throw error;
      await new Promise((resolve) =>
        setTimeout(resolve, retryDelayMs * attempt),
      );
    }
  }
}

async function readCurrentGeneration(filePath: string): Promise<string | null> {
  try {
    const linkStats = await lstat(filePath);
    if (linkStats.isSymbolicLink()) {
      throw new EnvironmentConfigStoreUnavailableError('ELOOP', 'read');
    }
    if (!linkStats.isFile()) {
      throw new EnvironmentConfigStoreUnavailableError('EISDIR', 'read');
    }
  } catch (error) {
    if (error instanceof EnvironmentConfigStoreUnavailableError) throw error;
    if (errorCode(error) === 'ENOENT') return null;
    throw new EnvironmentConfigStoreUnavailableError(
      reportedErrorCode(error),
      'read',
    );
  }
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  let handle;
  try {
    handle = await open(filePath, fsConstants.O_RDONLY | noFollow);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw new EnvironmentConfigStoreUnavailableError(
      reportedErrorCode(error),
      'read',
    );
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw new EnvironmentConfigStoreUnavailableError('EISDIR', 'read');
    }
    return hashEnvironmentConfigBytes(await handle.readFile());
  } catch (error) {
    if (error instanceof EnvironmentConfigStoreUnavailableError) throw error;
    throw new EnvironmentConfigStoreUnavailableError(
      reportedErrorCode(error),
      'read',
    );
  } finally {
    await handle.close();
  }
}

function validateAndSerializeFile(
  file: CoreConfigPersistedEnvironmentFile,
): string {
  for (const environment of file.data.environments) {
    if ('encryptedVariables' in environment) {
      if (
        environment.encryptedVariables.length < 4 ||
        !CORE_CONFIG_ENVIRONMENT_BASE64_PATTERN.test(
          environment.encryptedVariables,
        )
      ) {
        throw new EnvironmentConfigStoreInvalidArgumentError(
          'Encrypted environment variables must be valid base64.',
        );
      }
    }
  }
  const serialized = JSON.stringify(file, null, 2);
  if (
    Buffer.byteLength(serialized, 'utf8') >
    CORE_CONFIG_ENVIRONMENT_FILE_MAX_BYTES
  ) {
    throw new EnvironmentConfigStoreTooLargeError();
  }
  return serialized;
}

export interface EnvironmentConfigFileStore {
  save(
    params: ConfigEnvironmentSaveParams,
    callEnd?: EnvironmentConfigSaveCallEnd,
  ): Promise<ConfigEnvironmentSaveResult>;
}

export function createEnvironmentConfigFileStore(options: {
  readonly filePath: string;
  readonly legacyDataFilePath?: string;
  readonly platform: EnvironmentConfigStorePlatform;
}): EnvironmentConfigFileStore {
  const { filePath, legacyDataFilePath, platform } = options;
  const renameFile = platform.renameFile ?? rename;
  const retryDelayMs = platform.retryDelayMs ?? 20;
  let queue: Promise<void> = Promise.resolve();

  const serialized = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = queue.then(operation, operation);
    queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  const writeAtomically = async (
    text: string,
    callEnd: EnvironmentConfigSaveCallEnd | undefined,
  ): Promise<void> => {
    const directory = dirname(filePath);
    try {
      assertNotEnded(callEnd);
      await mkdir(directory, {
        recursive: true,
        mode: ENVIRONMENT_CONFIG_DIR_MODE,
      });
      await chmodIfSupported(directory, ENVIRONMENT_CONFIG_DIR_MODE);
      const existing = await lstat(filePath).catch((error: unknown) => {
        if (errorCode(error) === 'ENOENT') return null;
        throw error;
      });
      if (existing?.isSymbolicLink()) {
        throw new EnvironmentConfigStoreUnavailableError('ELOOP', 'write');
      }
      if (existing && !existing.isFile()) {
        throw new EnvironmentConfigStoreUnavailableError('EISDIR', 'write');
      }
      assertNotEnded(callEnd);
      const temporary = join(
        directory,
        `.${basename(filePath)}-${randomUUID()}.tmp`,
      );
      try {
        const handle = await open(
          temporary,
          'wx',
          ENVIRONMENT_CONFIG_FILE_MODE,
        );
        try {
          await handle.writeFile(text, 'utf8');
          await handle.sync();
        } finally {
          await handle.close();
        }
        await chmodIfSupported(temporary, ENVIRONMENT_CONFIG_FILE_MODE);
        await renameWithRetry(
          temporary,
          filePath,
          renameFile,
          retryDelayMs,
          callEnd,
        );
      } catch (error) {
        await unlink(temporary).catch(() => undefined);
        throw error;
      }
      await chmodIfSupported(filePath, ENVIRONMENT_CONFIG_FILE_MODE);
      try {
        await platform.flushDirectory(directory);
      } catch (flushError) {
        throw new EnvironmentConfigStoreUnavailableError(
          reportedErrorCode(flushError),
          'flush',
        );
      }
    } catch (error) {
      if (
        error instanceof EnvironmentConfigStoreUnavailableError ||
        error instanceof EnvironmentConfigStoreCancelledError ||
        error instanceof EnvironmentConfigStoreDeadlineExceededError
      )
        throw error;
      throw new EnvironmentConfigStoreUnavailableError(
        reportedErrorCode(error),
        'write',
      );
    }
  };

  const removeLegacyDataFileBestEffort = async (): Promise<void> => {
    if (!legacyDataFilePath || legacyDataFilePath === filePath) return;
    try {
      const stats = await lstat(legacyDataFilePath);
      if (stats.isFile()) {
        await unlink(legacyDataFilePath);
      }
    } catch {
      // Best-effort cleanup after `<secure>/environments.json` is durable.
    }
  };

  return {
    save: (params, callEnd) => {
      assertNotEnded(callEnd);
      return serialized(async () => {
        assertNotEnded(callEnd);
        if (params.expectedSecureRootHash !== undefined) {
          const actualSecureRootHash = await hashCanonicalSecureStorageDir(
            dirname(filePath),
            platform.os ? { os: platform.os } : undefined,
          );
          if (actualSecureRootHash !== params.expectedSecureRootHash) {
            throw new EnvironmentConfigStoreUnavailableError(
              'SECURE_ROOT_MISMATCH',
              'write',
            );
          }
        }
        const text = validateAndSerializeFile(params.file);
        const currentGeneration = await readCurrentGeneration(filePath);
        assertNotEnded(callEnd);
        if (currentGeneration !== params.expectedGeneration) {
          throw new EnvironmentConfigStoreConflictError();
        }
        await writeAtomically(text, callEnd);
        if (params.removeLegacyDataFile === true) {
          await removeLegacyDataFileBestEffort();
        }
        return { generation: hashEnvironmentConfigBytes(text) };
      });
    },
  };
}
