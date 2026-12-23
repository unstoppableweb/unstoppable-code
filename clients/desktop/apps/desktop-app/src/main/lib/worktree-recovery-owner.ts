import type {
  WorkerPipelineHostRequest,
  WorkerPipelineOwnerRequest,
  WorkerPipelineOwnerResult,
} from '@canopy/protocol/canopy-core';
import {
  daemonPipelineOwnerGeneration,
  ensureDaemonPipelineOwnerSettlement,
  setDaemonPipelineOwnerScopeHandler,
  type DaemonPipelineOwnerAnswer,
} from '../pipelines/daemon-pipeline-owner';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';

type RecoveryRequest = Extract<
  WorkerPipelineOwnerRequest,
  {
    action: `owner.worktree.recovery.${string}`;
  }
>;

const pending = new Set<string>();

function reviewKey(
  { action, params }: RecoveryRequest,
  deadlineAt: string,
): string {
  return JSON.stringify([
    daemonPipelineOwnerGeneration(),
    action,
    params.workspaceId,
    params.operationId,
    params.revision,
    'action' in params ? params.action : null,
    deadlineAt,
  ]);
}

async function applyReviewedEffect(
  request: RecoveryRequest,
  signal: AbortSignal,
): Promise<WorkerPipelineOwnerResult> {
  switch (request.action) {
    case 'owner.worktree.recovery.finish': {
      const { finishWorktreeRecovery } =
        await import('./worktree-recovery-finish');
      signal.throwIfAborted();
      return {
        kind: 'worktree.recovery.finish',
        result: await finishWorktreeRecovery(request.params),
      };
    }
    case 'owner.worktree.recovery.resolve': {
      const { resolveWorktreeArchive } =
        await import('./worktree-archive-resolution');
      signal.throwIfAborted();
      return {
        kind: 'worktree.recovery.resolve',
        result: await resolveWorktreeArchive(request.params),
      };
    }
    case 'owner.worktree.recovery.setAside': {
      const { setAsideWorktreeRecovery } =
        await import('./worktree-recovery-set-aside');
      signal.throwIfAborted();
      return {
        kind: 'worktree.recovery.setAside',
        result: await setAsideWorktreeRecovery(request.params),
      };
    }
  }
}

async function answerRecoveryRequest(
  { request, deadlineAt }: WorkerPipelineHostRequest,
  signal: AbortSignal,
): Promise<DaemonPipelineOwnerAnswer> {
  if (
    (request.action !== 'owner.worktree.recovery.resolve' &&
      request.action !== 'owner.worktree.recovery.finish' &&
      request.action !== 'owner.worktree.recovery.setAside') ||
    signal.aborted ||
    Date.parse(deadlineAt) <= Date.now() ||
    !pending.delete(reviewKey(request, deadlineAt))
  )
    return {
      result: {
        status: 'failure',
        failureReason: null,
        outputs: {},
        message: 'No matching archive review.',
      },
    };

  return {
    result: {
      status: 'owner',
      value: await applyReviewedEffect(request, signal),
    },
  };
}

// The daemon can request exactly the reviewed transition once, only while
// this desktop is awaiting its response. A reconnect cannot replay an effect.
export async function withPendingRecoveryReview<T>(
  request: RecoveryRequest,
  deadlineMs: number,
  send: (deadlineAt: string) => Promise<T>,
): Promise<T> {
  setDaemonPipelineOwnerScopeHandler(
    'core:worktree-recovery',
    answerRecoveryRequest,
  );
  try {
    await ensureDaemonPipelineOwnerSettlement();
  } catch {
    throw new CanopyOperationError({
      kind: 'unavailable',
      message: 'Archive recovery requires the reviewing desktop.',
      retry: { kind: 'never' },
    });
  }
  const deadlineAt = new Date(Date.now() + deadlineMs).toISOString();
  const key = reviewKey(request, deadlineAt);
  if (pending.has(key))
    throw new CanopyOperationError({
      kind: 'conflict',
      message: 'Archive recovery is already in progress.',
      retry: { kind: 'never' },
    });
  pending.add(key);
  try {
    return await send(deadlineAt);
  } finally {
    pending.delete(key);
  }
}
