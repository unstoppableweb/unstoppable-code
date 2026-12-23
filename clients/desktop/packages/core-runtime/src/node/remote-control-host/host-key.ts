import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import {
  CORE_REMOTE_CONTROL_HOST_ERROR_CODES,
  type CoreRemoteControlHostIdentity,
} from '@canopy/protocol/canopy-core';
import { REMOTE_CONTROL_LABEL } from '@canopy/protocol/ui-labels';
import { CanopyOperationError } from '../../runtime/errors';
import type { DaemonVaultFamilyRow } from '../vault/families';
import {
  createVaultFamilyAuthority,
  type GitHubCredentialIdentity,
  type VaultFamilyAuthorityOptions,
  type VaultFamilyPresence,
} from '../vault/github-credential-authority';
import { remoteControlDeviceIdForPublicKey } from '../vault/remote-control-device-id-record';
import { VAULT_FAMILY_OWNED_PUT_GENERATION } from '../vault/repository/family-custody';

/**
 * The host key in the daemon vault (CAN-10761): made here, written once per
 * identity to the owned `remote-control-host-key` family, and never read
 * back or returned. Only its public half leaves, as the host's identity.
 */
export interface RemoteControlHostKey {
  /** Whether the vault holds a key, read without its material. */
  presence(): Promise<VaultFamilyPresence>;
  /** Makes a new key, replacing any held one, and returns its public identity. */
  create(): Promise<CoreRemoteControlHostIdentity>;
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

/** A fresh Ed25519 key: its PKCS#8 bytes and its public identity. */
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
  };
}
