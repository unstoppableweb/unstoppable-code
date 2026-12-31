import { createPrivateKey, createPublicKey, randomUUID } from 'node:crypto';
import type {
  VaultBlockReason,
  VaultFamilyWriter,
  VaultRepository,
  VaultSecretPin,
} from '../../vault/contracts';
import type {
  MigrationFamilyPorts,
  MigrationSnapshotPort,
} from './migration-ports';
import { remoteControlDeviceIdForPublicKey } from './remote-control-device-id-record';

export const REMOTE_CONTROL_DEVICE_KEY_FAMILY = 'remote-control-device-key';

export type RemoteControlDeviceKeyRead =
  | {
      readonly kind: 'available';
      readonly key: Uint8Array;
      readonly pin: VaultSecretPin;
    }
  | { readonly kind: 'absent' | 'ambiguous' | 'unavailable' }
  | { readonly kind: 'blocked'; readonly reason: VaultBlockReason };

export async function readRemoteControlDeviceKey(
  repository: Pick<VaultRepository, 'list' | 'get'>,
): Promise<RemoteControlDeviceKeyRead> {
  const entries = (await repository.list()).filter(
    (entry) => entry.family === REMOTE_CONTROL_DEVICE_KEY_FAMILY,
  );
  const [entry] = entries;
  if (!entry) return { kind: 'absent' };
  if (entries.length > 1) return { kind: 'ambiguous' };
  const read = await repository.get(entry.ref);
  switch (read.kind) {
    case 'available':
      return { kind: 'available', key: read.material, pin: read.pin };
    case 'blocked':
      return { kind: 'blocked', reason: read.reason };
    case 'not_found':
      return { kind: 'absent' };
    default:
      return { kind: 'unavailable' };
  }
}

export function deriveRemoteControlDeviceId(pkcs8: Uint8Array): string | null {
  try {
    const key = createPrivateKey({
      key: Buffer.from(pkcs8.buffer, pkcs8.byteOffset, pkcs8.byteLength),
      format: 'der',
      type: 'pkcs8',
    });
    if (key.asymmetricKeyType !== 'ed25519') return null;
    const { x } = createPublicKey(key).export({ format: 'jwk' });
    return remoteControlDeviceIdForPublicKey(Buffer.from(x ?? '', 'base64url'));
  } catch {
    return null;
  }
}

export function createRemoteControlDeviceKeyPorts(options: {
  readonly writer: VaultFamilyWriter;
  readonly repository: Pick<VaultRepository, 'list' | 'get'>;
  readonly snapshot: MigrationSnapshotPort;
}): MigrationFamilyPorts {
  const label = 'Remote Control device key';
  return {
    slot: REMOTE_CONTROL_DEVICE_KEY_FAMILY,
    snapshot: options.snapshot,
    importer: {
      import: async ({ idempotencyKey, value, replace, generation }) => {
        if (deriveRemoteControlDeviceId(value) !== generation)
          throw new Error('The value is not the observed device key.');
        const common = {
          idempotencyKey,
          label,
          expiresAt: null,
          material: value,
        };
        const put = await options.writer.put(
          replace
            ? { ...common, ...replace }
            : {
                ...common,
                family: REMOTE_CONTROL_DEVICE_KEY_FAMILY,
                entryId: null,
                expectedRevision: null,
              },
        );
        if (put.kind !== 'committed')
          throw new Error('The device key import did not commit.');
      },
    },
    use: {
      use: async ({ pin, generation, successorKeys }) => {
        const read = await readRemoteControlDeviceKey(options.repository);
        if (read.kind !== 'available') return { kind: 'unavailable' };
        try {
          const matches =
            read.pin.ref.vaultId === pin.ref.vaultId &&
            read.pin.ref.entryId === pin.ref.entryId &&
            read.pin.revision === pin.revision &&
            deriveRemoteControlDeviceId(read.key) === generation;
          return matches
            ? {
                kind: 'used',
                receipt: { id: randomUUID(), pin, successorKeys },
              }
            : { kind: 'unavailable' };
        } finally {
          read.key.fill(0);
        }
      },
    },
  };
}
