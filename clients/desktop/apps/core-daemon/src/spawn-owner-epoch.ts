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

export interface SpawnOwnerEpoch {
  state(): 'open' | 'closed';
  serverProof(connectionId: string, challenge: string): string | null;
  unseal(family: string, generation: string, envelope: Uint8Array): Buffer;
  dispose(): void;
}

export interface SpawnOwnerEpochOptions {
  readonly secret: Uint8Array | undefined;
  readonly dataRootHash: string;
  readonly verifier: CanopyOwnerProofVerifier | undefined;
  readonly onSwap?: (listener: (ownerGeneration: number) => void) => () => void;
  readonly families: readonly string[];
}

const SECRET_BYTES = 32;
const DATA_ROOT_HASH = /^[0-9a-f]{64}$/;
const SERVER_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const EPOCH_PROBE = 'spawn-owner-epoch';

function allZero(bytes: Uint8Array): boolean {
  return bytes.every((byte) => byte === 0);
}

function refused(): Error {
  return new Error('The spawn owner epoch is closed.');
}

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
    if (closed || derived.some(({ status }) => status === 'rejected')) close();
  }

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

export interface DaemonOwnerProof {
  readonly verifier: CanopyOwnerProofVerifier | undefined;
  dispose(): void;
}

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
