import { readFile } from 'node:fs/promises';
import type { SecureStorageFailure } from '@canopy/execution-engine/types/secure-storage';
import { getSecureStorageFailure } from './secure-storage-policy';

export type SecureMigrationResult<T> =
  | { status: 'current'; value: T }
  | {
      status: 'storage-error';
      error: Error;
      secureStorageFailure: SecureStorageFailure;
    }
  | { status: 'absent' }
  | { status: 'current-error'; error: Error };

interface SecureStorageMigrationOptions<T> {
  currentPath: string;
  decode: (raw: Buffer) => T;
}

function isMissingFileError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error('Secure store read failed');
}

export async function migrateSecureStorageFile<T>(
  options: SecureStorageMigrationOptions<T>,
): Promise<SecureMigrationResult<T>> {
  try {
    const raw = await readFile(options.currentPath);
    try {
      return { status: 'current', value: options.decode(raw) };
    } catch (error) {
      const secureStorageFailure = getSecureStorageFailure(error);
      if (secureStorageFailure) {
        return {
          status: 'storage-error',
          error: asError(error),
          secureStorageFailure,
        };
      }
      return { status: 'current-error', error: asError(error) };
    }
  } catch (error) {
    if (!isMissingFileError(error)) {
      return { status: 'current-error', error: asError(error) };
    }
  }

  return { status: 'absent' };
}
