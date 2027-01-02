import { readFile } from 'node:fs/promises';
import { legacyPatCiphertextGeneration } from '@canopy/core-runtime/node/vault';
import { getGitHubPatFilePath, getLegacyGitHubPatFilePath } from './paths';
import { getSecretStoragePolicy } from './secure-storage-policy';
import { isMissingFileError } from './fs-utils';

export async function readGitHubPatSeed(): Promise<{
  readonly secret: string;
  readonly generation: string;
} | null> {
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
