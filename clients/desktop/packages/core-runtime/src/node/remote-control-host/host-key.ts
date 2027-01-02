import { createPublicKey, generateKeyPairSync, randomBytes } from 'node:crypto';
import {
  CORE_REMOTE_CONTROL_HOST_ERROR_CODES,
  type CoreRemoteControlHostIdentity,
} from '@canopy/protocol/canopy-core';
import { REMOTE_CONTROL_LABEL } from '@canopy/protocol/ui-labels';
import { CanopyOperationError } from '../../runtime/errors';
import {
  REMOTE_CONTROL_HOST_SESSION_PURPOSE,
  type DaemonVaultFamilyRow,
} from '../vault/families';
import {
  createVaultFamilyAuthority,
  type GitHubCredentialIdentity,
  type VaultFamilyAuthorityOptions,
  type VaultFamilyPresence,
} from '../vault/github-credential-authority';
import { remoteControlDeviceIdForPublicKey } from '../vault/remote-control-device-id-record';
import { VAULT_FAMILY_OWNED_PUT_GENERATION } from '../vault/repository/family-custody';

export interface RemoteControlHostKey {
  presence(): Promise<VaultFamilyPresence>;
  create(): Promise<CoreRemoteControlHostIdentity>;
  withSessionKey<T>(use: (pkcs8: Uint8Array) => Promise<T>): Promise<T>;
  checkPair(host: CoreRemoteControlHostIdentity): Promise<'match' | 'mismatch'>;
}

const ED25519 = { name: 'Ed25519' } as const;

async function checkRemoteControlHostKeyPair(
  pkcs8: Uint8Array,
  host: CoreRemoteControlHostIdentity,
): Promise<'match' | 'mismatch'> {
  const bytes = new Uint8Array(pkcs8);
  let privateKey: CryptoKey;
  try {
    privateKey = await crypto.subtle.importKey('pkcs8', bytes, ED25519, false, [
      'sign',
    ]);
  } catch {
    return 'mismatch';
  } finally {
    bytes.fill(0);
    pkcs8.fill(0);
  }
  const raw = new Uint8Array(Buffer.from(host.publicKey, 'base64url'));
  if (remoteControlDeviceIdForPublicKey(Buffer.from(raw)) !== host.deviceId)
    return 'mismatch';
  let publicKey: CryptoKey;
  try {
    publicKey = await crypto.subtle.importKey('raw', raw, ED25519, false, [
      'verify',
    ]);
  } catch {
    return 'mismatch';
  }
  const challenge = new Uint8Array(randomBytes(32));
  const signature = await crypto.subtle.sign(ED25519, privateKey, challenge);
  return (await crypto.subtle.verify(ED25519, publicKey, signature, challenge))
    ? 'match'
    : 'mismatch';
}

export type RemoteControlHostKeyOptions = Pick<
  VaultFamilyAuthorityOptions,
  'repository' | 'probeKeyIfDue' | 'writer'
> &
  Required<Pick<VaultFamilyAuthorityOptions, 'journal'>> & {
    readonly row: DaemonVaultFamilyRow;
    readonly identity: GitHubCredentialIdentity;
  };

export function remoteControlHostKeyUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: CORE_REMOTE_CONTROL_HOST_ERROR_CODES.keyUnavailable,
    message: `This computer's secure storage can't keep the ${REMOTE_CONTROL_LABEL.toLowerCase()} key right now.`,
    retry: { kind: 'never' },
  });
}

export function generateRemoteControlHostKey(): {
  readonly pkcs8: Uint8Array;
  readonly identity: CoreRemoteControlHostIdentity;
} {
  const { privateKey } = generateKeyPairSync('ed25519');
  const { x } = createPublicKey(privateKey).export({ format: 'jwk' });
  const raw = Buffer.from(x ?? '', 'base64url');
  const deviceId = remoteControlDeviceIdForPublicKey(raw);
  if (deviceId === null) throw new Error('The host key has no public key.');
  return {
    pkcs8: privateKey.export({ format: 'der', type: 'pkcs8' }),
    identity: { deviceId, publicKey: raw.toString('base64url') },
  };
}

export function createRemoteControlHostKey(
  options: RemoteControlHostKeyOptions,
): RemoteControlHostKey {
  const identity = Object.freeze({
    brandId: options.identity.brandId,
    build: options.identity.build,
  });
  const authority = createVaultFamilyAuthority({
    row: options.row,
    identity,
    repository: options.repository,
    probeKeyIfDue: options.probeKeyIfDue,
    writer: options.writer,
    journal: options.journal,
    legacyGeneration: () => Promise.resolve(VAULT_FAMILY_OWNED_PUT_GENERATION),
  });
  const withSessionKey = async <T>(
    use: (pkcs8: Uint8Array) => Promise<T>,
  ): Promise<T> => {
    const resolved = await authority
      .resolve(REMOTE_CONTROL_HOST_SESSION_PURPOSE)
      .catch(() => null);
    if (resolved?.kind !== 'available') throw remoteControlHostKeyUnavailable();
    try {
      return await use(resolved.material);
    } finally {
      resolved.material.fill(0);
    }
  };
  return {
    presence: () => authority.presence(),
    create: async () => {
      const key = generateRemoteControlHostKey();
      try {
        const result = await authority.set({
          source: identity,
          legacyGeneration: VAULT_FAMILY_OWNED_PUT_GENERATION,
          material: key.pkcs8,
        });
        if (result.kind !== 'committed')
          throw remoteControlHostKeyUnavailable();
        return key.identity;
      } catch (error) {
        if (error instanceof CanopyOperationError) throw error;
        throw remoteControlHostKeyUnavailable();
      } finally {
        key.pkcs8.fill(0);
      }
    },
    withSessionKey,
    checkPair: (host) =>
      withSessionKey((pkcs8) =>
        checkRemoteControlHostKeyPair(pkcs8, host),
      ).catch((error: unknown) => {
        if (
          error instanceof CanopyOperationError &&
          error.payload.code ===
            CORE_REMOTE_CONTROL_HOST_ERROR_CODES.keyUnavailable
        )
          throw error;
        throw remoteControlHostKeyUnavailable();
      }),
  };
}
