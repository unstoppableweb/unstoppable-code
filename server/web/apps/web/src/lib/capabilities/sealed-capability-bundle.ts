import type { CloudMemoryAdmission } from '@/lib/memory-sync/cloud-memory-policy';
import { createHash } from 'node:crypto';
import {
  CAPABILITY_BUNDLE_MEMORY_TREE_ROOT,
  formatCapabilityBundleDigest,
  isCapabilityBundleV1,
  serializeCanonicalCapabilityBundle,
  type CapabilityBundleV1,
} from '@canopy/protocol/capability-bundle';
import {
  AAD_FIELD_SEPARATOR,
  decryptSecret,
  encryptSecret,
  type EncryptionEnv,
  type EncryptSecretResult,
} from '@/lib/crypto/envelope-encryption';

/** Trusted saved chat identity, never supplied by bundle contents. */
export type CapabilityBundleIdentity = Pick<
  CloudMemoryAdmission,
  'ownerUserId'
> & {
  readonly chatExternalId: string;
};

/** A storage failure never carries recall, paths, hashes or crypto exceptions. */
export class CapabilityBundleStorageError extends Error {
  constructor() {
    super(
      'Capability bundle storage is unavailable or failed integrity validation',
    );
    this.name = 'CapabilityBundleStorageError';
  }
}

export function hasCapabilityBundleMemory(bundle: CapabilityBundleV1): boolean {
  return (
    bundle.memory !== undefined ||
    bundle.fileTrees?.some(
      (tree) => tree.root === CAPABILITY_BUNDLE_MEMORY_TREE_ROOT,
    ) === true
  );
}

function bundleAad(digest: string, identity: CapabilityBundleIdentity): string {
  return [
    'cloud-capability-bundle',
    'sealed-v1',
    digest,
    identity.ownerUserId,
    identity.chatExternalId,
  ].join(AAD_FIELD_SEPARATOR);
}

export function canonicalBundleDigest(canonical: string): string {
  return formatCapabilityBundleDigest(
    createHash('sha256').update(canonical, 'utf8').digest('base64url'),
  );
}

export function sealCapabilityBundle(
  canonical: string,
  digest: string,
  identity: CapabilityBundleIdentity,
  env: EncryptionEnv = process.env,
): EncryptSecretResult {
  try {
    if (canonicalBundleDigest(canonical) !== digest)
      throw new CapabilityBundleStorageError();
    return encryptSecret(canonical, bundleAad(digest, identity), env);
  } catch {
    throw new CapabilityBundleStorageError();
  }
}

export function openCapabilityBundle(
  sealed: EncryptSecretResult,
  digest: string,
  identity: CapabilityBundleIdentity,
  env: EncryptionEnv = process.env,
): CapabilityBundleV1 {
  try {
    const canonical = decryptSecret(
      sealed.envelope,
      sealed.keyVersion,
      bundleAad(digest, identity),
      env,
    );
    const bundle: unknown = JSON.parse(canonical);
    if (
      !isCapabilityBundleV1(bundle) ||
      serializeCanonicalCapabilityBundle(bundle) !== canonical ||
      canonicalBundleDigest(canonical) !== digest
    )
      throw new CapabilityBundleStorageError();
    return bundle;
  } catch {
    throw new CapabilityBundleStorageError();
  }
}
