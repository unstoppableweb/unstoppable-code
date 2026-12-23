import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { createCanopyOwnerProof } from '@canopy/core-transport';
import {
  CORE_RUNTIME_CLAIM_OWNER_CODES,
  type CanopyErrorPayload,
} from '@canopy/protocol/canopy-core';
import type { PlatformPipePeer } from '../../platform/platform-services';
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

/**
 * A claiming connection's peer, as the host read it, never as the client said.
 * macOS and Linux: the kernel's socket credentials. Windows: the named-pipe
 * client's identity, read from its impersonation token after first input.
 */
export type CanopyOwnerClaimPeer =
  | { readonly uid: number; readonly pid: number }
  | { readonly pipe: PlatformPipePeer };

/**
 * Whether a Windows pipe client may take over (CAN-6986 PR5). Only token
 * facts count: the client's user SID equals the daemon's, at medium integrity
 * or above, outside an AppContainer and without restricting SIDs
 * (`same-user`); it is not below the daemon (lower integrity or another
 * elevation state, either way); and its token's session is the daemon's.
 * Another logged-on session of the same user (RDP, fast user switching) sees
 * the same global pipe name, but never takes over a daemon whose owner lived in
 * this session. `unidentified`, any other trust, a null fact and a malformed
 * record all refuse. The pid is the client's own claim and never authorizes.
 */
export function canopyWindowsPipeClaimAuthorized(peer: unknown): boolean {
  if (typeof peer !== 'object' || peer === null) return false;
  return (
    Reflect.get(peer, 'trust') === 'same-user' &&
    Reflect.get(peer, 'belowServer') === false &&
    Reflect.get(peer, 'sameSession') === true
  );
}

export type CanopyOwnerProcessState =
  | { readonly state: 'running'; readonly startIdentity: string }
  | { readonly state: 'absent' }
  | { readonly state: 'unknown' };

type CanopyOwnerHandoverStart =
  | {
      /** The spawn's owner secret; copied, so the caller zero-fills its own. */
      readonly secret: Uint8Array;
      /** The launcher that spawned this daemon, from its handoff. */
      readonly owner: CanopyOwnerProcess;
      readonly vacant?: never;
    }
  | {
      /**
       * A service daemon with no handoff (CAN-10787): no secret verifies
       * and the first authorized claim takes ownership.
       */
      readonly vacant: true;
      readonly secret?: never;
      readonly owner?: never;
    };

type CanopyOwnerHandoverBase = CanopyOwnerHandoverStart & {
  readonly dataRootHash: string;
  readonly inspectProcess: (pid: number) => Promise<CanopyOwnerProcessState>;
  /**
   * Whether `pid` exists, read synchronously; when false, `inspectProcess`
   * reports `absent` too, so `state()` sees a reaped owner as claim
   * admission does. A zombie or a reused pid reads present until a claim
   * inspects it or the lease lapses: at most the 10 s grace after the
   * owner's last owner connection closes, or, under the spawn owner's pid
   * rule (before its first owner connection), until the zombie is reaped.
   * Without it, `state()` knows only what a claim saw.
   */
  readonly processPresent?: (pid: number) => boolean;
  /**
   * How long the owner stays alive after its last owner-proved connection
   * closes, or after a claim before its first one (CAN-10553). Defaults to
   * CANOPY_OWNER_LEASE_GRACE_MS; tests pass a shorter one.
   */
  readonly leaseGraceMs?: number;
  /** A monotonic clock in ms; tests pass their own. */
  readonly now?: () => number;
};

export type CanopyOwnerHandoverOptions = CanopyOwnerHandoverBase &
  (
    | {
        /** This daemon's own user; a claim from any other uid is refused. */
        readonly uid: number;
      }
    | {
        /**
         * Windows: claims arrive over the named pipe and authorize only by
         * `canopyWindowsPipeClaimAuthorized`; a uid peer is refused.
         */
        readonly windowsPipe: true;
      }
  );

/**
 * CAN-10553: the owner lease's grace. Under the desktop's 30 s claim retry
 * budget (OWNER_CLAIM_RETRY), so a reopened desktop still takes over from a
 * decoy within one attempt cycle.
 */
export const CANOPY_OWNER_LEASE_GRACE_MS = 10_000;

/**
 * The daemon's owner secret and the process holding it (CAN-6986 B). A
 * reopened desktop takes ownership only from a dead owner (CAN-10553, the
 * owner lease): no connection that proved the current owner's secret is open
 * and the last one closed, or the claim was made, more than the grace ago; or
 * the recorded pid is gone or now names a process with another start
 * identity. The pid only ever proves death: on Windows it is the pipe's
 * opener and on POSIX the socket's connector, neither of which has to be the
 * claimant, so a decoy holding the claim's handle never keeps the owner
 * alive. The spawn owner (generation 0, an honest pid from the launcher's
 * stdin) is alive by its pid until its first owner connection.
 */
export interface CanopyOwnerHandover {
  /** Verifies proofs against the current owner's secret only. */
  readonly verifier: CanopyOwnerProofVerifier;
  /**
   * Installs `secret` as the owner's and the peer's process as the owner, or
   * throws a typed refusal. `peer` is the host's read, never the client's.
   */
  claim(request: {
    readonly peer: CanopyOwnerClaimPeer | null | undefined;
    readonly secret: unknown;
  }): Promise<{ readonly ownerGeneration: number }>;
  /**
   * Records an open connection that has just proved the current owner's
   * secret; call it synchronously after that proof verified, so it counts
   * for the generation it proved. Returns the close report, which counts
   * once and nothing once the owner has changed since.
   */
  ownerConnected(): () => void;
  /** Fires after each swap; returns its unsubscribe. */
  onSwap(listener: (ownerGeneration: number) => void): () => void;
  /**
   * `vacant` once claim admission would find the owner dead: no lease holds
   * it, or its process is gone or was seen with another start identity. The
   * last owner's secret still verifies until someone claims.
   */
  state(): CanopyOwnerHandoverState;
  dispose(): void;
}

export interface CanopyOwnerHandoverState {
  readonly owner: 'vacant' | 'held';
  readonly ownerGeneration: number;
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
  const secret = options.vacant === true ? randomBytes(32) : options.secret;
  let current = createCanopyOwnerProofVerifier({
    secret,
    dataRootHash: options.dataRootHash,
  });
  // The verifier holds its own copy; a vacant start's secret is never shared.
  if (options.vacant === true) secret.fill(0);
  // pid 0 never matches an authorized claimant, whose pid is positive.
  let owner: CanopyOwnerProcess = options.owner ?? {
    pid: 0,
    startIdentity: '',
  };
  let generation = 0;
  const graceMs = options.leaseGraceMs ?? CANOPY_OWNER_LEASE_GRACE_MS;
  const now = options.now ?? ((): number => performance.now());
  /** The current generation's open owner-proved connections. */
  let connected = 0;
  /**
   * When the lease last lost its connections; null: the spawn owner's pid
   * rule. A vacant start's lease lapsed long ago, so its owner is dead.
   */
  let releasedAt: number | null = options.vacant ? -Infinity : null;
  /** Counts owner-proved connections ever reported, so a takeover sees a renewal. */
  let renewals = 0;
  /** The generation whose owner a process check proved dead; death is final. */
  let deadGeneration: number | null = null;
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

  /** Whether the lease alone keeps the owner, with no word on its pid. */
  const leased = (): boolean =>
    connected > 0 || (releasedAt !== null && now() - releasedAt < graceMs);

  const lapsed = (): boolean => releasedAt !== null && !leased();

  /** Records the current owner's death, unless a claim replaced it meanwhile. */
  const died = (inspected: number): true => {
    if (inspected === generation) deadGeneration = inspected;
    return true;
  };

  const dead = async (recorded: CanopyOwnerProcess): Promise<boolean> => {
    if (deadGeneration === generation || lapsed()) return true;
    const pidRule = releasedAt === null && connected === 0;
    const inspected = generation;
    const observed = await options.inspectProcess(recorded.pid);
    if (observed.state === 'absent') return died(inspected);
    if (observed.state === 'unknown') {
      // An unreadable pid proves nothing either way: a held lease still holds.
      if (pidRule) throw new CanopyOperationError(OWNER_UNKNOWN);
      return false;
    }
    return observed.startIdentity !== recorded.startIdentity && died(inspected);
  };

  /** `dead()`'s verdict without inspecting: an absent pid is its first test. */
  const knownDead = (): boolean => {
    if (deadGeneration === generation || lapsed()) return true;
    const present = options.processPresent;
    if (!present || !positivePid(owner.pid)) return false;
    let exists: boolean;
    try {
      exists = present(owner.pid);
    } catch {
      return false;
    }
    return !exists && died(generation);
  };

  /**
   * The claimant's pid once its peer is authorized, else null. The pid is
   * only a fast path to the new owner's death; on Windows it is the pipe's
   * opener, which need not be the claimant (CAN-10553).
   */
  const claimant = (
    peer: CanopyOwnerClaimPeer | null | undefined,
  ): number | null => {
    if (!peer) return null;
    const pid =
      'uid' in options
        ? 'uid' in peer && peer.uid === options.uid
          ? peer.pid
          : null
        : 'pipe' in peer && canopyWindowsPipeClaimAuthorized(peer.pipe)
          ? peer.pipe.pid
          : null;
    return pid !== null && positivePid(pid) ? pid : null;
  };

  const swap = async (
    peer: CanopyOwnerClaimPeer | null | undefined,
    secret: unknown,
  ): Promise<{ readonly ownerGeneration: number }> => {
    if (disposed) throw new CanopyOperationError(HANDOVER_CLOSED);
    const pid = claimant(peer);
    if (pid === null) throw new CanopyOperationError(PEER_REFUSED);
    if (typeof secret !== 'string' || !SECRET_PATTERN.test(secret))
      throw new CanopyOperationError(CLAIM_INVALID);
    if (pid === owner.pid && holds(secret))
      return { ownerGeneration: generation };
    const renewalsSeen = renewals;
    if (!(await dead(owner))) throw new CanopyOperationError(OWNER_ALIVE);
    const observed = await options.inspectProcess(pid);
    if (observed.state !== 'running')
      throw new CanopyOperationError(CLAIM_INVALID);
    if (disposed) throw new CanopyOperationError(HANDOVER_CLOSED);
    // The owner proved its secret again while the processes were inspected:
    // it renewed its lease, so it is alive and keeps ownership (fail closed).
    if (renewals !== renewalsSeen) throw new CanopyOperationError(OWNER_ALIVE);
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
    owner = { pid, startIdentity: observed.startIdentity };
    generation += 1;
    // The claimant gets the grace to connect with the new secret, no more.
    connected = 0;
    releasedAt = now();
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
    ownerConnected(): () => void {
      const proved = generation;
      connected += 1;
      renewals += 1;
      let open = true;
      return (): void => {
        if (!open) return;
        open = false;
        if (proved !== generation) return;
        connected -= 1;
        if (connected === 0) releasedAt = now();
      };
    },
    onSwap(listener) {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
    state(): CanopyOwnerHandoverState {
      return {
        owner: knownDead() ? 'vacant' : 'held',
        ownerGeneration: generation,
      };
    },
    dispose(): void {
      disposed = true;
      listeners.clear();
      current.dispose();
    },
  };
}
