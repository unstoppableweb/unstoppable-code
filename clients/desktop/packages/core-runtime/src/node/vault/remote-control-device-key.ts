import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomUUID,
} from 'node:crypto';
import type {
  VaultBlockReason,
  VaultFamilyWriter,
  VaultRepository,
  VaultSecretPin,
} from '../../vault/contracts';
import type {
  MigrationFamilyPorts,
  MigrationHostOs,
  MigrationSlotDefinition,
  MigrationSnapshotPort,
} from './migration-ports';

/** ADR 7's copy slot: Electron keeps its own key file until CAN-8398 retires it. */
export const REMOTE_CONTROL_DEVICE_KEY_FAMILY = 'remote-control-device-key';

export type RemoteControlDeviceKeyRead =
  | {
      readonly kind: 'available';
      /** A fresh copy; the caller zeroes it after use. */
      readonly key: Uint8Array;
      readonly pin: VaultSecretPin;
    }
  | { readonly kind: 'absent' | 'ambiguous' | 'unavailable' }
  | { readonly kind: 'blocked'; readonly reason: VaultBlockReason };

/**
 * The daemon host's in-process read of the Remote Control device key. Trusted
 * composition only: no core.vault operation returns it, and core-runtime's
 * barrels don't export it (CAN-8407).
 */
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

/**
 * The device key's ADR 7 copy slot on darwin. Not on MIGRATION_ENABLED_SLOTS:
 * tests and qualification pass it explicitly, and enabling it is its own PR
 * after #11704's Known limits are fixed.
 */
export const REMOTE_CONTROL_DEVICE_KEY_SLOT: MigrationSlotDefinition =
  Object.freeze({
    id: REMOTE_CONTROL_DEVICE_KEY_FAMILY,
    platforms: Object.freeze<MigrationHostOs[]>(['darwin']),
    copy: true as const,
  });

/**
 * Electron's device ID: base64url of the first 16 bytes of SHA-256 over the
 * raw Ed25519 public key. Null for anything that is not an Ed25519 PKCS#8 key.
 */
export function deriveRemoteControlDeviceId(pkcs8: Uint8Array): string | null {
  try {
    const key = createPrivateKey({
      key: Buffer.from(pkcs8.buffer, pkcs8.byteOffset, pkcs8.byteLength),
      format: 'der',
      type: 'pkcs8',
    });
    if (key.asymmetricKeyType !== 'ed25519') return null;
    const { x } = createPublicKey(key).export({ format: 'jwk' });
    const raw = Buffer.from(x ?? '', 'base64url');
    if (raw.length !== 32) return null;
    return createHash('sha256')
      .update(raw)
      .digest()
      .subarray(0, 16)
      .toString('base64url');
  } catch {
    return null;
  }
}

/**
 * The slot's import and use ports. The writer is injected by trusted
 * composition: DaemonVault.writer refuses this managed family.
 */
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
      // The module zeroes `value` on every path; the writer keeps its own copy.
      import: async ({ idempotencyKey, value, replace, generation }) => {
        // A key that isn't the observed source generation never lands.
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
      // Verified only when the stored copy at the recorded pin derives the
      // device ID recorded as the attempt's generation.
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
