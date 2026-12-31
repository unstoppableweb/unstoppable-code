import { Buffer } from 'node:buffer';
import {
  createCanopyDaemonServerProof,
  createCanopyOwnerProof,
  deriveVaultSeedKey,
  openVaultFamilySeed,
} from '@canopy/core-transport';
import {
  createCanopyOwnerProofVerifier,
  type CanopyOwnerHandover,
  type CanopyOwnerProofVerifier,
} from '@canopy/core-runtime/node';

/**
 * CAN-5865 L10 (F-A): the daemon's spawn owner epoch, from spawn until the
 * first owner swap. Only inside it does the daemon prove its spawn secret to
 * the launching desktop's peer or open a seed sealed to that secret.
 */
export interface SpawnOwnerEpoch {
  /**
   * `open` only while the daemon can show no swap has happened; anything else,
   * including a throw, is `closed` for good.
   */
  state(): 'open' | 'closed';
  /** `createCanopyDaemonServerProof` with the spawn secret while open, else null. */
  serverProof(connectionId: string, challenge: string): string | null;
  /** A seed's plaintext for one of `families` while open; throws otherwise. The caller zero-fills it. */
  unseal(family: string, generation: string, envelope: Uint8Array): Buffer;
  /** Closes the epoch and zero-fills the secret and keys. */
  dispose(): void;
}

export interface SpawnOwnerEpochOptions {
  /** The launcher's handoff secret; copied, since main zero-fills its own after startup. A CLI start has none. */
  readonly secret: Uint8Array | undefined;
  readonly dataRootHash: string;
  /** The verifier the control plane admits owners with: the handover's, else the static one. */
  readonly verifier: CanopyOwnerProofVerifier | undefined;
  /** The handover's swap notification; absent when no handover is composed (no swap path). */
  readonly onSwap?: (listener: (ownerGeneration: number) => void) => () => void;
  /**
   * The families whose seeds may be sealed to the spawn secret: the workflow
   * data keys on every OS (CAN-10549) and the Windows device-key mirror row
   * (CAN-5865 q-11).
   */
  readonly families: readonly string[];
}

const SECRET_BYTES = 32;
const DATA_ROOT_HASH = /^[0-9a-f]{64}$/;
const SERVER_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
/** The probe's connection id, as `owner-handover.ts` probes its own verifier. */
const EPOCH_PROBE = 'spawn-owner-epoch';

function allZero(bytes: Uint8Array): boolean {
  return bytes.every((byte) => byte === 0);
}

function refused(): Error {
  return new Error('The spawn owner epoch is closed.');
}

/**
 * Registers its swap listener before its first await, so composing it before
 * any other listener makes it the first to run; resolves once its keys exist.
 * Never rejects: any failure leaves it closed.
 */
export async function createSpawnOwnerEpoch(
  options: SpawnOwnerEpochOptions,
): Promise<SpawnOwnerEpoch> {
  const { dataRootHash, verifier } = options;
  const secret = options.secret ? Buffer.from(options.secret) : null;
  const keys = new Map<string, Buffer>();
  let closed = false;
  let unsubscribe: (() => void) | undefined;

  const close = (): void => {
    closed = true;
    secret?.fill(0);
    for (const key of keys.values()) key.fill(0);
  };

  try {
    // It must never throw: a throwing listener rejects a claim that has
    // already swapped, and stops the listeners after it.
    unsubscribe = options.onSwap?.(() => {
      try {
        close();
      } catch {
        closed = true;
      }
    });
    if (!DATA_ROOT_HASH.test(dataRootHash)) close();
  } catch {
    close();
  }
  if (secret && !closed) {
    const derived = await Promise.allSettled(
      options.families.map(async (family): Promise<void> => {
        const key = await deriveVaultSeedKey(secret, dataRootHash, family);
        keys.set(family, key);
      }),
    );
    // A refused secret or family, or a swap during the derivation, zero-fills
    // whatever keys did arrive.
    if (closed || derived.some(({ status }) => status === 'rejected')) close();
  }

  /** Every condition, re-read on each call; one failure latches. */
  const open = (): boolean => {
    if (closed) return false;
    const holds =
      secret !== null &&
      secret.length === SECRET_BYTES &&
      !allZero(secret) &&
      verifier !== undefined &&
      verifier.verify(
        EPOCH_PROBE,
        createCanopyOwnerProof(secret, EPOCH_PROBE, dataRootHash),
      ) === true &&
      [...keys.values()].every((key) => !allZero(key));
    if (!holds) close();
    return holds;
  };

  const state = (): 'open' | 'closed' => {
    try {
      return open() ? 'open' : 'closed';
    } catch {
      close();
      return 'closed';
    }
  };

  const epoch = {
    state,
    serverProof(connectionId: string, challenge: string): string | null {
      if (
        connectionId.length === 0 ||
        !SERVER_CHALLENGE.test(challenge) ||
        state() !== 'open' ||
        secret === null
      )
        return null;
      try {
        return createCanopyDaemonServerProof(
          secret,
          connectionId,
          dataRootHash,
          challenge,
        );
      } catch {
        return null;
      }
    },
    unseal(family: string, generation: string, envelope: Uint8Array): Buffer {
      const key = keys.get(family);
      if (!key || state() !== 'open') throw refused();
      return openVaultFamilySeed({ key, family, generation, envelope });
    },
    dispose(): void {
      try {
        unsubscribe?.();
      } finally {
        close();
      }
    },
    toJSON(): never {
      throw new Error('A spawn owner epoch is not serializable.');
    },
    [Symbol.for('nodejs.util.inspect.custom')](): string {
      return '[SpawnOwnerEpoch]';
    },
  };
  return epoch;
}

/** The daemon's one owner-proof verifier, for the control plane and the epoch. */
export interface DaemonOwnerProof {
  readonly verifier: CanopyOwnerProofVerifier | undefined;
  /** Zero-fills a static verifier's secret; a handover's goes with the handover. */
  dispose(): void;
}

/**
 * The handover's verifier when one is composed, else a static one over the
 * spawn secret. With a handover it builds no copy of its own, so after the
 * first swap the daemon keeps none outside the epoch, which zero-fills its
 * own (CAN-5865 L10).
 */
export function composeDaemonOwnerProof(options: {
  readonly secret: Uint8Array | undefined;
  readonly dataRootHash: string;
  readonly handover: CanopyOwnerHandover | undefined;
}): DaemonOwnerProof {
  if (options.handover)
    return { verifier: options.handover.verifier, dispose: () => undefined };
  const verifier = options.secret
    ? createCanopyOwnerProofVerifier({
        secret: options.secret,
        dataRootHash: options.dataRootHash,
      })
    : undefined;
  return { verifier, dispose: () => verifier?.dispose() };
}
