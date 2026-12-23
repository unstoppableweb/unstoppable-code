import { readFile } from 'node:fs/promises';
import { legacyPatCiphertextGeneration } from '@canopy/core-runtime/node/vault';
import { getLegacyLinearTokenFilePath, getLinearTokenFilePath } from './paths';
import { getSecretStoragePolicy } from './secure-storage-policy';
import { isMissingFileError } from './fs-utils';

/**
 * CAN-10292: the stored Linear token for the daemon's copy, as
 * `readGitHubPatSeed` reads the PAT. Read-only: no migration, rewrite or
 * report, so a token only in the internal-shared folder waits for main's read
 * to migrate it (the daemon doesn't hash that folder either).
 */
export async function readLinearTokenSeed(): Promise<{
  readonly secret: string;
  readonly generation: string;
} | null> {
  // The daemon's generation source is the first of these that exists.
  for (const path of [
    getLinearTokenFilePath(),
    getLegacyLinearTokenFilePath(),
  ]) {
    let encrypted: Buffer;
    try {
      encrypted = await readFile(path);
    } catch (error) {
      if (isMissingFileError(error)) continue;
      return null;
    }
    try {
      const secret = getSecretStoragePolicy().decrypt(encrypted);
      return secret
        ? { secret, generation: legacyPatCiphertextGeneration(encrypted) }
        : null;
    } catch {
      return null;
    }
  }
  return null;
}
