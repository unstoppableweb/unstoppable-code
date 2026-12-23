import { readFile } from 'node:fs/promises';
import { getLegacyLinearTokenFilePath, getLinearTokenFilePath } from './paths';
import type { StoredSecretReadResult } from '@canopy/desktop-shared/types';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import {
  getSecretStoragePolicy,
  getSecureStorageFailure,
} from './secure-storage-policy';
import { isMissingFileError } from './fs-utils';

const TOKEN_TTL_MS = 5 * 60 * 1000;

let cachedToken: string | null = null;
let cachedAt = 0;
let cachedBackend: string | null = null;

/*
 * Main's read of `linear-token.enc`, for the readers still named debt until
 * they move to the daemon (previews, scope, team keys). CAN-10593 removed
 * the read-path "migration": it never wrote, so this reads the first
 * existing of the two files the daemon's seed hashes, as before. Saves still
 * write the file; L-3b's owned save stops that.
 */
export async function readStoredLinearTokenWithStatus(): Promise<
  StoredSecretReadResult<string>
> {
  return readStoredLinearTokenResult();
}

async function readStoredLinearTokenResult(): Promise<
  StoredSecretReadResult<string>
> {
  const policy = getSecretStoragePolicy();
  try {
    let raw: Buffer;
    try {
      raw = await readFile(getLinearTokenFilePath());
    } catch (error) {
      if (!isMissingFileError(error))
        return { status: 'error', error: readFailure(error) };
      try {
        return {
          status: 'ok',
          value: policy.decrypt(await readFile(getLegacyLinearTokenFilePath())),
        };
      } catch (legacyError) {
        if (isMissingFileError(legacyError))
          return { status: 'ok', value: null };
        throw legacyError;
      }
    }
    try {
      return { status: 'ok', value: policy.decrypt(raw) };
    } catch (error) {
      const failure = getSecureStorageFailure(error);
      return failure
        ? { status: 'storage-error', failure }
        : { status: 'error', error: readFailure(error) };
    }
  } catch (error) {
    const failure = getSecureStorageFailure(error);
    return failure
      ? { status: 'storage-error', failure }
      : { status: 'error', error };
  }
}

function readFailure(error: unknown): Error {
  return error instanceof Error ? error : new Error('Secure store read failed');
}

function backendIdentity(): string {
  return JSON.stringify([
    hostOperatingSystem(),
    getSecretStoragePolicy().getStatus().backend,
  ]);
}

export async function resolveLinearToken(): Promise<string> {
  const policy = getSecretStoragePolicy();
  if (cachedToken !== null && Date.now() - cachedAt < TOKEN_TTL_MS) {
    try {
      policy.assertCanRead();
      if (cachedBackend === backendIdentity()) return cachedToken;
    } catch {
      return '';
    }
  }
  const result = await readStoredLinearTokenResult();
  if (result.status !== 'ok') return '';
  const token = result.value ?? '';
  cachedToken = token;
  cachedAt = Date.now();
  cachedBackend = backendIdentity();
  return token;
}

export function invalidateLinearTokenCache(): void {
  cachedToken = null;
  cachedAt = 0;
  cachedBackend = null;
}
