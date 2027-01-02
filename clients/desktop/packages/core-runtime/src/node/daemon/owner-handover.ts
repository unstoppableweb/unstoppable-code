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

export interface CanopyOwnerProcess {
  readonly pid: number;
  readonly startIdentity: string;
}

export type CanopyOwnerClaimPeer =
  | { readonly uid: number; readonly pid: number }
  | { readonly pipe: PlatformPipePeer };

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
      readonly secret: Uint8Array;
      readonly owner: CanopyOwnerProcess;
      readonly vacant?: never;
      readonly lastOwner?: never;
    }
  | {
      readonly vacant: true;
      readonly lastOwner?: CanopyOwnerProcess;
      readonly secret?: never;
      readonly owner?: never;
    };

type CanopyOwnerHandoverBase = CanopyOwnerHandoverStart & {
  readonly dataRootHash: string;
  readonly inspectProcess: (pid: number) => Promise<CanopyOwnerProcessState>;
  readonly processPresent?: (pid: number) => boolean;
  readonly saveOwner?: (owner: CanopyOwnerProcess) => Promise<void>;
  readonly saveOwnerLimitMs?: number;
  readonly leaseGraceMs?: number;
  readonly now?: () => number;
};

export type CanopyOwnerHandoverOptions = CanopyOwnerHandoverBase &
  (
    | {
        readonly uid: number;
      }
    | {
        readonly windowsPipe: true;
      }
  );

export const CANOPY_OWNER_LEASE_GRACE_MS = 10_000;

export interface CanopyOwnerHandover {
  readonly verifier: CanopyOwnerProofVerifier;
  claim(request: {
    readonly peer: CanopyOwnerClaimPeer | null | undefined;
    readonly secret: unknown;
    readonly refuseWhileOwnerRuns?: unknown;
  }): Promise<{ readonly ownerGeneration: number }>;
  ownerConnected(): () => void;
  onSwap(
    listener: (ownerGeneration: number, owner: CanopyOwnerProcess) => void,
  ): () => void;
  state(): CanopyOwnerHandoverState;
  ownerProcessGone(): boolean;
  ownerProcessInspected(): Promise<void>;
  dispose(): void;
}

export interface CanopyOwnerHandoverState {
  readonly owner: 'vacant' | 'held';
  readonly ownerGeneration: number;
}

const SECRET_PATTERN = /^[0-9a-f]{64}$/;
const HOLDS_CHECK = 'owner-handover';

function ownerAlive({ pid }: CanopyOwnerProcess): CanopyOperationError {
  return new CanopyOperationError({
    code: CORE_RUNTIME_CLAIM_OWNER_CODES.ownerAlive,
    kind: 'unavailable',
    message: "The background service's owner is still running.",
    ...(positivePid(pid) && { details: { ownerPid: pid } }),
    retry: { kind: 'same_request', delayMs: 2000 },
  });
}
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

const SAVE_OWNER_LIMIT_MS = 5_000;

async function endWithin(
  work: () => Promise<void>,
  limitMs: number,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      work(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, limitMs);
      }),
    ]);
  } catch {
    return;
  } finally {
    clearTimeout(timer);
  }
}

export function createCanopyOwnerHandover(
  options: CanopyOwnerHandoverOptions,
): CanopyOwnerHandover {
  const secret = options.vacant === true ? randomBytes(32) : options.secret;
  let current = createCanopyOwnerProofVerifier({
    secret,
    dataRootHash: options.dataRootHash,
  });
  if (options.vacant === true) secret.fill(0);
  let owner: CanopyOwnerProcess = options.owner ??
    options.lastOwner ?? {
      pid: 0,
      startIdentity: '',
    };
  let generation = 0;
  const graceMs = options.leaseGraceMs ?? CANOPY_OWNER_LEASE_GRACE_MS;
  const now = options.now ?? ((): number => performance.now());
  let connected = 0;
  let releasedAt: number | null = options.vacant ? -Infinity : null;
  let renewals = 0;
  let deadGeneration: number | null = null;
  let disposed = false;
  let queue: Promise<unknown> = Promise.resolve();
  const listeners = new Set<Parameters<CanopyOwnerHandover['onSwap']>[0]>();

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

  const leased = (): boolean =>
    connected > 0 || (releasedAt !== null && now() - releasedAt < graceMs);

  const lapsed = (): boolean => releasedAt !== null && !leased();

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
      if (pidRule) throw new CanopyOperationError(OWNER_UNKNOWN);
      return false;
    }
    return observed.startIdentity !== recorded.startIdentity && died(inspected);
  };

  const runsWithoutLease = async (
    recorded: CanopyOwnerProcess,
  ): Promise<boolean> => {
    if (deadGeneration === generation || !positivePid(recorded.pid))
      return false;
    const inspected = generation;
    const observed = await options
      .inspectProcess(recorded.pid)
      .catch((): CanopyOwnerProcessState => ({ state: 'unknown' }));
    if (observed.state === 'unknown') return false;
    if (
      observed.state === 'running' &&
      observed.startIdentity === recorded.startIdentity
    )
      return true;
    died(inspected);
    return false;
  };

  const processDead = (): boolean => {
    if (deadGeneration === generation) return true;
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

  const knownDead = (): boolean => lapsed() || processDead();

  let inspecting: {
    readonly generation: number;
    readonly done: Promise<void>;
  } | null = null;
  const inspectOwner = (): void => {
    if (inspecting?.generation === generation || !positivePid(owner.pid))
      return;
    const inspected = generation;
    const { pid, startIdentity } = owner;
    const done: Promise<void> = options
      .inspectProcess(pid)
      .then((observed) => {
        if (
          observed.state === 'absent' ||
          (observed.state === 'running' &&
            observed.startIdentity !== startIdentity)
        )
          died(inspected);
      })
      .catch(() => undefined)
      .finally(() => {
        if (inspecting?.done === done) inspecting = null;
      });
    inspecting = { generation: inspected, done };
  };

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
    refuseWhileOwnerRuns: unknown,
  ): Promise<{ readonly ownerGeneration: number }> => {
    if (disposed) throw new CanopyOperationError(HANDOVER_CLOSED);
    const pid = claimant(peer);
    if (pid === null) throw new CanopyOperationError(PEER_REFUSED);
    if (typeof secret !== 'string' || !SECRET_PATTERN.test(secret))
      throw new CanopyOperationError(CLAIM_INVALID);
    if (
      refuseWhileOwnerRuns !== undefined &&
      typeof refuseWhileOwnerRuns !== 'boolean'
    )
      throw new CanopyOperationError(CLAIM_INVALID);
    if (pid === owner.pid && holds(secret))
      return { ownerGeneration: generation };
    const renewalsSeen = renewals;
    if (!(await dead(owner))) throw ownerAlive(owner);
    if (
      refuseWhileOwnerRuns === true &&
      pid !== owner.pid &&
      (await runsWithoutLease(owner))
    )
      throw ownerAlive(owner);
    const observed = await options.inspectProcess(pid);
    if (observed.state !== 'running')
      throw new CanopyOperationError(CLAIM_INVALID);
    if (disposed) throw new CanopyOperationError(HANDOVER_CLOSED);
    if (renewals !== renewalsSeen) throw ownerAlive(owner);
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
    connected = 0;
    releasedAt = now();
    for (const listener of [...listeners]) listener(generation, owner);
    const { saveOwner } = options;
    if (saveOwner)
      await endWithin(
        () => saveOwner(owner),
        options.saveOwnerLimitMs ?? SAVE_OWNER_LIMIT_MS,
      );
    return { ownerGeneration: generation };
  };

  return {
    verifier: {
      verify: (connectionId, proof): boolean =>
        current.verify(connectionId, proof),
      verifyPeer: (connectionId, proof): boolean =>
        current.verifyPeer(connectionId, proof),
    },
    claim({ peer, secret, refuseWhileOwnerRuns }) {
      const result = queue.then(() => swap(peer, secret, refuseWhileOwnerRuns));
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
    ownerProcessGone(): boolean {
      if (disposed || connected > 0) return false;
      if (processDead()) return true;
      inspectOwner();
      return false;
    },
    ownerProcessInspected(): Promise<void> {
      return inspecting?.generation === generation
        ? inspecting.done
        : Promise.resolve();
    },
    dispose(): void {
      disposed = true;
      listeners.clear();
      current.dispose();
    },
  };
}
