import {
  legacyPatCiphertextGeneration,
  readLegacyLinearCiphertext,
} from '@canopy/core-runtime/node/vault';
import { getDataDir } from './paths';
import { getSecretStoragePolicy } from './secure-storage-policy';

export async function readLinearTokenSeed(): Promise<{
  readonly secret: string;
  readonly generation: string;
} | null> {
  const encrypted = await readLegacyLinearCiphertext(getDataDir());
  if (!encrypted) return null;
  const secret = getSecretStoragePolicy().decrypt(encrypted);
  return secret
    ? { secret, generation: legacyPatCiphertextGeneration(encrypted) }
    : null;
}
