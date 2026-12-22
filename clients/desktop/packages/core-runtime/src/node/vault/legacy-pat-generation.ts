import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolveLegacyCredentialPaths } from '../secure-data-dir';
import { LINEAR_TOKEN_OWNED_FAMILY_ROW } from './families';
import type { GitHubCredentialIdentity } from './github-credential-authority';

export function legacyPatCiphertextGeneration(ciphertext: Uint8Array): string {
  return createHash('sha256').update(ciphertext).digest('hex');
}

/**
 * Any family row's legacy ciphertext (the PAT's, Linear's), despite the name.
 * Never decrypts or mutates the source. Read errors stop lookup, not fall through.
 */
export function createLegacyPatGenerationReader(options: {
  readonly identity: GitHubCredentialIdentity;
  readonly paths: readonly string[];
}): (source: GitHubCredentialIdentity) => Promise<string | null> {
  const identity = { ...options.identity };
  const paths = [...options.paths];
  return async (source): Promise<string | null> => {
    if (
      !identity.brandId ||
      !identity.build ||
      source.brandId !== identity.brandId ||
      source.build !== identity.build
    )
      throw new Error('Legacy credential identity mismatch.');
    const ciphertext = await readLegacyCiphertext(paths);
    return ciphertext ? legacyPatCiphertextGeneration(ciphertext) : null;
  };
}

/**
 * Read-only migration source for the native decryptor. Core resolves exactly
 * the daemon's two build-owned paths. The caller cannot supply ciphertext
 * from the wire for Electron to decrypt or obtain a path to mutate.
 */
export async function readLegacyLinearCiphertext(
  dataRoot: string,
): Promise<Buffer | null> {
  const legacy = LINEAR_TOKEN_OWNED_FAMILY_ROW.legacy;
  if (!legacy) return null;
  return readLegacyCiphertext(
    resolveLegacyCredentialPaths({
      dataRoot,
      environment: process.env,
      fileName: legacy.fileName,
    }),
  );
}

async function readLegacyCiphertext(
  paths: readonly string[],
): Promise<Buffer | null> {
  for (const path of paths) {
    try {
      return await readFile(path);
    } catch (error) {
      if (
        typeof error !== 'object' ||
        error === null ||
        !('code' in error) ||
        error.code !== 'ENOENT'
      )
        throw new Error('Legacy generation unavailable.');
    }
  }
  return null;
}
