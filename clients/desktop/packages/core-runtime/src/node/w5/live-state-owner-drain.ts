import { randomUUID } from 'node:crypto';
import type {
  WorkerPipelineHostRequest,
  WorkerPipelineOwnerRequest,
} from '@canopy/protocol/canopy-core';
import { PipelineHostUnavailableError } from '../pipeline/execution/host-requests';
import type { PipelineOwnerChannel } from '../pipeline/execution/owner-channel';
import type {
  W5LiveStateLease,
  W5LiveStateLeasePort,
} from './lifecycle-effect-ports';
import type { WorktreeRecordTarget } from './lifecycle-ports';

/*
 * The cross-process live-state drain (CAN-9912 D3-2, CAN-10006): core-daemon
 * asks Electron main, which owns a worktree's browser tasks, agent sessions,
 * terminals, pipelines and app-advisor watchers, to fence, drain, release and
 * commit them, over the owner channel's reserved scope `core:w5`. Nothing here
 * ever reads a missing, refused or late answer as done (invariants I2, I4).
 */

/** The reserved owner scope the live-state requests are raised in. */
export const W5_LIVE_STATE_OWNER_SCOPE = 'core:w5';

/** How long one step waits for main; a drain stops agents and terminals. */
export const W5_LIVE_STATE_DEADLINE_MS = 120_000;

export type W5LiveStateStep = 'fence' | 'drain' | 'release' | 'commit';

export type W5LiveStateErrorCode =
  /** No app is connected that answers live-state requests: nothing was asked. */
  | 'w5.liveState.unavailable'
  /** The app answered that the step failed. */
  | 'w5.liveState.refused'
  /** The step may or may not have run: no answer in time, or the app left. */
  | 'w5.liveState.outcomeUnknown';

export type W5LiveStateErrorReason =
  | 'not-connected'
  | 'refused'
  | 'timeout'
  | 'owner-lost'
  | 'unconfirmed';

const MESSAGES: Readonly<Record<W5LiveStateErrorReason, string>> = {
  'not-connected':
    'Open the app to finish: it owns this worktree’s running sessions, terminals and watchers.',
  refused: 'The app could not stop this worktree’s running work.',
  timeout: 'The app did not confirm in time that this worktree’s work stopped.',
  'owner-lost':
    'The app closed before it confirmed that this worktree’s work stopped.',
  unconfirmed:
    'The app’s answer did not confirm that this worktree’s work stopped.',
};

/** A live-state step that did not run, or whose outcome is not known. */
export class W5LiveStateError extends Error {
  readonly code: W5LiveStateErrorCode;
  /** Retrying can succeed: the app may connect, or the step may finish. */
  readonly retryable: boolean;
  constructor(
    readonly step: W5LiveStateStep,
    readonly reason: W5LiveStateErrorReason,
    /** The app's own failure message, for a refusal. */
    readonly ownerMessage?: string,
  ) {
    super(MESSAGES[reason]);
    this.name = 'W5LiveStateError';
    this.code =
      reason === 'not-connected'
        ? 'w5.liveState.unavailable'
        : reason === 'refused'
          ? 'w5.liveState.refused'
          : 'w5.liveState.outcomeUnknown';
    this.retryable = reason !== 'refused';
  }
}

export interface W5OwnerLiveStatePortOptions {
  readonly owner: Pick<
    PipelineOwnerChannel,
    'broker' | 'ownerSubscribed' | 'onOwnerEpochEnd'
  >;
  readonly deadlineMs?: number;
}

type LiveStateRequest = Extract<
  WorkerPipelineOwnerRequest,
  { action: `owner.w5.liveState.${W5LiveStateStep}` }
>;

/**
 * The lease port over the daemon's owner channel. A lease is bound to the
 * owner session it started under: once that session ends, main has released
 * the lease's fences, so every later call refuses as `owner-lost`.
 */
export function createW5OwnerLiveStatePort(
  options: W5OwnerLiveStatePortOptions,
): W5LiveStateLeasePort {
  const { owner } = options;
  const deadlineMs = options.deadlineMs ?? W5_LIVE_STATE_DEADLINE_MS;
  let epoch = 0;
  /** Aborts every request in flight when its owner session ends. */
  const inFlight = new Set<AbortController>();
  owner.onOwnerEpochEnd(() => {
    epoch += 1;
    for (const controller of Array.from(inFlight))
      controller.abort(new W5OwnerLostSignal());
  });

  async function raise(
    step: W5LiveStateStep,
    holderId: string,
    worktree: WorktreeRecordTarget | null,
    leaseEpoch: number,
  ): Promise<void> {
    if (!owner.ownerSubscribed())
      throw new W5LiveStateError(step, 'not-connected');
    if (leaseEpoch !== epoch) throw new W5LiveStateError(step, 'owner-lost');
    const target =
      worktree === null
        ? null
        : {
            workspaceId: worktree.workspaceId,
            worktreeId: worktree.worktreeId,
          };
    const request = {
      action: `owner.w5.liveState.${step}`,
      holderId,
      worktree: target,
    } as LiveStateRequest;
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new W5TimeoutSignal()),
      deadlineMs,
    );
    timer.unref?.();
    inFlight.add(controller);
    const envelope: WorkerPipelineHostRequest = {
      requestId: randomUUID(),
      executionId: W5_LIVE_STATE_OWNER_SCOPE,
      jobId: '_run',
      stepId: '_run',
      childExecutionId: null,
      attempt: 0,
      iteration: 0,
      owner: null,
      deadlineAt: new Date(Date.now() + deadlineMs).toISOString(),
      request,
    };
    let settlement: Awaited<ReturnType<typeof owner.broker.raiseOwner>>;
    try {
      settlement = await owner.broker.raiseOwner(envelope, controller.signal);
    } catch (error) {
      if (error instanceof W5OwnerLostSignal)
        throw new W5LiveStateError(step, 'owner-lost');
      if (error instanceof W5TimeoutSignal)
        throw new W5LiveStateError(step, 'timeout');
      // Raised to nobody: no owner serves the scope, or it is full.
      if (error instanceof PipelineHostUnavailableError)
        throw new W5LiveStateError(step, 'not-connected');
      throw new W5LiveStateError(step, 'unconfirmed');
    } finally {
      clearTimeout(timer);
      inFlight.delete(controller);
    }
    const { result } = settlement;
    if (result.status === 'failure')
      throw new W5LiveStateError(step, 'refused', result.message ?? undefined);
    if (
      result.status !== 'owner' ||
      result.value.kind !== `w5.liveState.${step}` ||
      !('holderId' in result.value) ||
      result.value.holderId !== holderId
    )
      throw new W5LiveStateError(step, 'unconfirmed');
  }

  return {
    async holdFences<T>(
      work: (lease: W5LiveStateLease) => Promise<T>,
    ): Promise<T> {
      const holderId = randomUUID();
      const leaseEpoch = epoch;
      const call =
        (step: W5LiveStateStep) =>
        (target: WorktreeRecordTarget): Promise<void> =>
          raise(step, holderId, target, leaseEpoch);
      const lease: W5LiveStateLease = {
        holderId,
        fenceWorktree: call('fence'),
        drainWorktree: call('drain'),
        releaseWorktreeFence: call('release'),
        commitWorktreeFence: call('commit'),
      };
      try {
        return await work(lease);
      } finally {
        // Ending the holder lifts only its own fences. When it can't be sent,
        // the fences stay down until main's owner session ends, which also
        // releases them: the safe side, so the work's outcome stands.
        await raise('release', holderId, null, leaseEpoch).catch(
          () => undefined,
        );
      }
    },
  };
}

class W5OwnerLostSignal extends Error {}
class W5TimeoutSignal extends Error {}
