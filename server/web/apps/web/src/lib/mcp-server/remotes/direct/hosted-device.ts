import 'server-only';
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  type KeyObject,
} from 'node:crypto';
import {
  importDeviceIdentityPkcs8,
  type DeviceIdentity,
} from '@canopy/remote-session';
import {
  HOSTED_DELEGATION_MAX_MS,
  HostedDelegationSchema,
  hostedDelegationSigningBytes,
  type HostedDelegation,
} from '@canopy/protocol/remote-control';
import {
  AAD_FIELD_SEPARATOR,
  decryptSecret,
  encryptSecret,
} from '@/lib/crypto/envelope-encryption';
import { prisma } from '@/lib/prisma';

export interface HostedControllerIdentity {
  deviceId: string;
  publicKey: string;
  privateKey: KeyObject;
}

function aad(userId: number, deviceId: string): string {
  return ['relay-hosted-device-key', userId, deviceId].join(
    AAD_FIELD_SEPARATOR,
  );
}

function publicIdentity(privateKey: KeyObject): {
  deviceId: string;
  publicKey: string;
} {
  if (privateKey.asymmetricKeyType !== 'ed25519')
    throw new Error('Hosted controller key is invalid.');
  const publicKey = createPublicKey(privateKey).export({ format: 'jwk' }).x;
  if (!publicKey)
    throw new Error('Hosted controller key has no public component.');
  return {
    publicKey,
    deviceId: createHash('sha256')
      .update(Buffer.from(publicKey, 'base64url'))
      .digest()
      .subarray(0, 16)
      .toString('base64url'),
  };
}

/** A user-row lock serializes creation across pods without ever replacing a pin. */
export async function getOrCreateHostedControllerIdentity(
  userId: number,
): Promise<HostedControllerIdentity> {
  const row = await prisma.$transaction(async (tx) => {
    const users = await tx.$queryRaw<
      Array<{ id: number }>
    >`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
    if (users.length !== 1)
      throw new Error('Hosted controller account is unavailable.');
    const existing = await tx.hostedRemoteControllerDevice.findUnique({
      where: { userId },
    });
    if (existing) return existing;
    const { privateKey } = generateKeyPairSync('ed25519');
    const identity = publicIdentity(privateKey);
    const sealed = encryptSecret(
      privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
      aad(userId, identity.deviceId),
    );
    return tx.hostedRemoteControllerDevice.create({
      data: {
        userId,
        ...identity,
        sealedPrivateKey: sealed.envelope,
        keyVersion: sealed.keyVersion,
      },
    });
  });
  // Decryption/key-version failures never regenerate the root.
  const privateKey = createPrivateKey({
    key: Buffer.from(
      decryptSecret(
        row.sealedPrivateKey,
        row.keyVersion,
        aad(userId, row.deviceId),
      ),
      'base64',
    ),
    format: 'der',
    type: 'pkcs8',
  });
  const identity = publicIdentity(privateKey);
  if (
    identity.deviceId !== row.deviceId ||
    identity.publicKey !== row.publicKey
  )
    throw new Error(
      'Hosted controller identity does not match its sealed key.',
    );
  return { ...identity, privateKey };
}

/** The ephemeral identity's key is transcript-bound in hello1. */
export async function createHostedDelegation(
  userId: number,
  sessionPublicKey: string,
  expiresAt: number,
  now = Date.now(),
): Promise<HostedDelegation> {
  if (
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= now ||
    expiresAt > now + HOSTED_DELEGATION_MAX_MS
  )
    throw new Error('Hosted delegation expiry is invalid.');
  const bytes = hostedDelegationSigningBytes(sessionPublicKey, expiresAt);
  const root = await getOrCreateHostedControllerIdentity(userId);
  return HostedDelegationSchema.parse({
    rootPublicKey: root.publicKey,
    sessionPublicKey,
    expiresAt,
    signature: sign(null, bytes, root.privateKey).toString('base64url'),
  });
}

/**
 * The root as a session identity for `@canopy/remote-session`. The imported
 * WebCrypto key is non-extractable and lives only for this process.
 */
export async function loadHostedRootSessionIdentity(
  userId: number,
): Promise<DeviceIdentity> {
  const root = await getOrCreateHostedControllerIdentity(userId);
  const identity = await importDeviceIdentityPkcs8(
    new Uint8Array(root.privateKey.export({ format: 'der', type: 'pkcs8' })),
  );
  if (identity.deviceId !== root.deviceId)
    throw new Error(
      'Hosted controller identity does not match its sealed key.',
    );
  return identity;
}
