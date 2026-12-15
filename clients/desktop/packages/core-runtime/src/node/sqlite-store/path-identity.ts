import type { BigIntStats } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, sep } from 'node:path';
import { SqliteStoreError } from './errors';

export function isLosslessAbsolutePath(path: string): boolean {
  return (
    isAbsolute(path) &&
    !path.includes('\0') &&
    Buffer.from(path, 'utf8').toString('utf8') === path &&
    path.split(sep).every((part) => part !== '.' && part !== '..')
  );
}

function filesystemPathUnavailable(): SqliteStoreError {
  return new SqliteStoreError('STORE_UNAVAILABLE', undefined, {
    step: 'folder_not_trusted',
  });
}

export function decodeFilesystemPath(bytes: Buffer): string {
  const path = bytes.toString('utf8');
  if (path.includes('\0') || !Buffer.from(path, 'utf8').equals(bytes)) {
    throw filesystemPathUnavailable();
  }
  return path;
}

export async function losslessRealpath(path: string): Promise<string> {
  const canonical = decodeFilesystemPath(
    await realpath(path, { encoding: 'buffer' }),
  );
  if (!isLosslessAbsolutePath(canonical)) throw filesystemPathUnavailable();
  return canonical;
}

/** Naming only. Store effects require the separate checked folder proof. */
export async function exactPathIdentity(path: string): Promise<string> {
  if (!isLosslessAbsolutePath(path)) {
    throw new SqliteStoreError('INVALID_REQUEST', undefined, { step: 'path' });
  }
  const missing: string[] = [];
  for (let current = path; ; current = dirname(current)) {
    const existing = await lstat(current, { bigint: true }).catch(
      (error: unknown): undefined => {
        if (
          typeof error === 'object' &&
          error !== null &&
          Reflect.get(error, 'code') === 'ENOENT' &&
          dirname(current) !== current
        ) {
          return undefined;
        }
        throw error;
      },
    );
    if (existing !== undefined) {
      const canonical = await losslessRealpath(current);
      if (
        missing.length !== 0 &&
        !sameDirectory(existing, await lstat(canonical, { bigint: true }))
      ) {
        throw filesystemPathUnavailable();
      }
      return join(canonical, ...missing);
    }
    missing.unshift(basename(current));
  }
}

function sameDirectory(existing: BigIntStats, canonical: BigIntStats): boolean {
  return (
    existing.isDirectory() &&
    canonical.isDirectory() &&
    existing.dev === canonical.dev &&
    existing.ino === canonical.ino
  );
}

/** Collision policy only; never use this spelling for filesystem operations. */
export function foldedPathIdentity(exactIdentity: string): string {
  return exactIdentity.normalize('NFC').toLowerCase();
}
