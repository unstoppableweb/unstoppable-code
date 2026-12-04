import { Buffer } from 'node:buffer';
import { createCanopyOwnerProof } from '@canopy/core-transport';
import {
  CORE_RUNTIME_CLAIM_OWNER_CODES,
  type CanopyErrorPayload,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import {
  createCanopyOwnerProofVerifier,
  type CanopyOwnerProofVerifier,
} from './owner-proof';

/** A process as the OS identifies it: a pid alone is never enough (CAN-6986). */
export interface CanopyOwnerProcess {
  readonly pid: number;
  readonly startIdentity: string;
}

/** The kernel's credentials for a claiming connection's peer. */
export interface CanopyOwnerClaimPeer {
  readonly uid: number;
  readonly pid: number;
}

export type CanopyOwnerProcessState =
  | { readonly state: 'running'; readonly startIdentity: string }
  | { readonly state: 'absent' }
  | { readonly state: 'unknown' };

export interface CanopyOwnerHandoverOptions {
  /** The spawn's owner secret; copied, so the caller zero-fills its own. */
  readonly secret: Uint8Array;
  readonly dataRootHash: string;
  /** The launcher that spawned this daemon, from its handoff. */
  readonly owner: CanopyOwnerProcess;
  /** This daemon's own user; a claim from any other uid is refused. */
  readonly uid: number;
  readonly inspectProcess: (pid: number) => Promise<CanopyOwnerProcessState>;
}

/**
 * The daemon's owner secret and the process holding it (CAN-6986 B). A
 * reopened desktop takes ownership only from a provably dead owner: the
 * recorded pid is gone, or now names a process with another start identity.
 */
export interface CanopyOwnerHandover {
  /** Verifies proofs against the current owner's secret only. */
  readonly verifier: CanopyOwnerProofVerifier;
  /**
   * Installs `secret` as the owner's and the peer's process as the owner, or
   * throws a typed refusal. `peer` is the kernel's, never the client's.
   */
  claim(request: {
    readonly peer: CanopyOwnerClaimPeer | null | undefined;
    readonly secret: unknown;
  }): Promise<{ readonly ownerGeneration: number }>;
  /** Fires after each swap; returns its unsubscribe. */
  onSwap(listener: (ownerGeneration: number) => void): () => void;
  dispose(): void;
}

const SECRET_PATTERN = /^[0-9a-f]{64}$/;
const HOLDS_CHECK = 'owner-handover';

const OWNER_ALIVE: CanopyErrorPayload = {
  code: CORE_RUNTIME_CLAIM_OWNER_CODES.ownerAlive,
  kind: 'unavailable',
  message: "The background service's owner is still running.",
  retry: { kind: 'same_request', delayMs: 2000 },
};
const OWNER_UNKNOWN: CanopyErrorPayload = {
  code: CORE_RUNTIME_CLAIM_OWNER_CODES.ownerUnknown,
  kind: 'unavailable',
  message: "The background service's owner could not be checked.",
  retry: { kind: 'same_request', delayMs: 2000 },
};
const PEER_REFUSED: CanopyErrorPayload = {
  code: CORE_RUNTIME_CLAIM_OWNER_CODES.peerRefused,
  kind: 'permission_denied',
  message: 'Only the same user may take over the background service.',
  retry: { kind: 'never' },
};
const CLAIM_INVALID: CanopyErrorPayload = {
  code: CORE_RUNTIME_CLAIM_OWNER_CODES.invalidState,
  kind: 'invalid_argument',
  message: 'The ownership claim is invalid.',
  retry: { kind: 'never' },
};
const HANDOVER_CLOSED: CanopyErrorPayload = {
  code: CORE_RUNTIME_CLAIM_OWNER_CODES.invalidState,
  kind: 'failed_precondition',
  message: 'Ownership can no longer be taken over.',
  retry: { kind: 'never' },
};

function positivePid(pid: number): boolean {
  return Number.isSafeInteger(pid) && pid > 0;
}

export function createCanopyOwnerHandover(
  options: CanopyOwnerHandoverOptions,
): CanopyOwnerHandover {
  let current = createCanopyOwnerProofVerifier({
    secret: options.secret,
    dataRootHash: options.dataRootHash,
  });
  let owner: CanopyOwnerProcess = options.owner;
  let generation = 0;
  let disposed = false;
  let queue: Promise<unknown> = Promise.resolve();
  const listeners = new Set<(ownerGeneration: number) => void>();

  /** Whether `secret` is the current owner's, so a repeated claim is a no-op. */
  const holds = (secret: string): boolean => {
    const bytes = Buffer.from(secret, 'hex');
    try {
      return current.verify(
        HOLDS_CHECK,
        createCanopyOwnerProof(bytes, HOLDS_CHECK, options.dataRootHash),
      );
    } finally {
      bytes.fill(0);
    }
  };

  const dead = async (recorded: CanopyOwnerProcess): Promise<boolean> => {
    const observed = await options.inspectProcess(recorded.pid);
    if (observed.state === 'absent') return true;
    if (observed.state === 'unknown')
      throw new CanopyOperationError(OWNER_UNKNOWN);
    return observed.startIdentity !== recorded.startIdentity;
  };

  const swap = async (
    peer: CanopyOwnerClaimPeer | null | undefined,
    secret: unknown,
  ): Promise<{ readonly ownerGeneration: number }> => {
    if (disposed) throw new CanopyOperationError(HANDOVER_CLOSED);
    if (!peer || peer.uid !== options.uid || !positivePid(peer.pid))
      throw new CanopyOperationError(PEER_REFUSED);
    if (typeof secret !== 'string' || !SECRET_PATTERN.test(secret))
      throw new CanopyOperationError(CLAIM_INVALID);
    if (peer.pid === owner.pid && holds(secret))
      return { ownerGeneration: generation };
    if (!(await dead(owner))) throw new CanopyOperationError(OWNER_ALIVE);
    const claimant = await options.inspectProcess(peer.pid);
    if (claimant.state !== 'running')
      throw new CanopyOperationError(CLAIM_INVALID);
    if (disposed) throw new CanopyOperationError(HANDOVER_CLOSED);
    const bytes = Buffer.from(secret, 'hex');
    try {
      const next = createCanopyOwnerProofVerifier({
        secret: bytes,
        dataRootHash: options.dataRootHash,
      });
      current.dispose();
      current = next;
    } finally {
      bytes.fill(0);
    }
    owner = { pid: peer.pid, startIdentity: claimant.startIdentity };
    generation += 1;
    for (const listener of [...listeners]) listener(generation);
    return { ownerGeneration: generation };
  };

  return {
    verifier: {
      verify: (connectionId, proof): boolean =>
        current.verify(connectionId, proof),
      verifyPeer: (connectionId, proof): boolean =>
        current.verifyPeer(connectionId, proof),
    },
    claim({ peer, secret }) {
      // One claim at a time, so two reopened apps never both swap.
      const result = queue.then(() => swap(peer, secret));
      queue = result.catch(() => undefined);
      return result;
    },
    onSwap(listener) {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
    dispose(): void {
      disposed = true;
      listeners.clear();
      current.dispose();
    },
  };
}
