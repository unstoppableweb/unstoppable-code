import { readFile } from 'node:fs/promises';
import { legacyPatCiphertextGeneration } from '@canopy/core-runtime/node/vault';
import { getGitHubPatFilePath, getLegacyGitHubPatFilePath } from './paths';
import { getSecretStoragePolicy } from './secure-storage-policy';
import { isMissingFileError } from './fs-utils';

/**
 * CAN-10232: the stored PAT for the daemon's copy, decrypted from the same
 * bytes its generation hashes. Read-only: no migration, rewrite or report.
 * Null when there is none or it can't be read; the next attach retries.
 */
export async function readGitHubPatSeed(): Promise<{
  readonly secret: string;
  readonly generation: string;
} | null> {
  // The daemon's generation source is the first of these that exists.
  for (const path of [getGitHubPatFilePath(), getLegacyGitHubPatFilePath()]) {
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
