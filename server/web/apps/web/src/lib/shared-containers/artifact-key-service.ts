import { randomBytes } from 'node:crypto';
import { ARTIFACT_CRYPTO_SCHEME } from '@canopy/artifact-crypto';
import type { SharedContainerContentRepresentation } from '@canopy/protocol/shared-containers';
import {
  AAD_FIELD_SEPARATOR,
  decryptSecret,
  encryptSecret,
  type EncryptionEnv,
} from '@/lib/crypto/envelope-encryption';

const ARTIFACT_DATA_KEY_BYTES = 32;

export interface SharedContainerArtifactKeyIdentity {
  containerAnchorKey: string;
  containerId: string;
  revisionId: string;
  artifactId: string;
  representation: SharedContainerContentRepresentation;
}

/**
 * Paths are intentionally excluded: unlike these UUID/enum/constant fields,
 * paths are caller-supplied and can contain the AAD separator. Keeping them out
 * preserves unambiguous field boundaries without a plaintext fallback.
 */
export function buildSharedContainerArtifactAad(
  input: SharedContainerArtifactKeyIdentity,
): string {
  return [
    'shared-container-artifact',
    ARTIFACT_CRYPTO_SCHEME,
    input.containerAnchorKey,
    input.containerId,
    input.revisionId,
    input.artifactId,
    input.representation,
  ].join(AAD_FIELD_SEPARATOR);
}

export interface WrappedSharedContainerArtifactKey {
  dataKey: Buffer;
  encryptedDataKey: string;
  encryptionKeyVersion: string;
  aad: string;
}

export function createSharedContainerArtifactKey(
  identity: SharedContainerArtifactKeyIdentity,
  env: EncryptionEnv = process.env,
  dataKey: Buffer = randomBytes(ARTIFACT_DATA_KEY_BYTES),
): WrappedSharedContainerArtifactKey {
  if (dataKey.byteLength !== ARTIFACT_DATA_KEY_BYTES) {
    throw new Error(
      `Shared-container artifact data key must be ${ARTIFACT_DATA_KEY_BYTES} bytes`,
    );
  }
  const aad = buildSharedContainerArtifactAad(identity);
  // The generic envelope helper is UTF-8 string based. Encode binary DEKs so
  // every possible 256-bit key round-trips without replacement characters.
  const wrapped = encryptSecret(dataKey.toString('base64'), aad, env);
  return {
    dataKey: Buffer.from(dataKey),
    encryptedDataKey: wrapped.envelope,
    encryptionKeyVersion: wrapped.keyVersion,
    aad,
  };
}

export function unwrapSharedContainerArtifactKey(
  input: SharedContainerArtifactKeyIdentity & {
    encryptedDataKey: string;
    encryptionKeyVersion: string;
  },
  env: EncryptionEnv = process.env,
): { dataKey: Buffer; aad: string } {
  const aad = buildSharedContainerArtifactAad(input);
  const encoded = decryptSecret(
    input.encryptedDataKey,
    input.encryptionKeyVersion,
    aad,
    env,
  );
  const dataKey = Buffer.from(encoded, 'base64');
  if (
    dataKey.byteLength !== ARTIFACT_DATA_KEY_BYTES ||
    dataKey.toString('base64') !== encoded
  ) {
    throw new Error('Malformed shared-container artifact data key');
  }
  return { dataKey, aad };
}
