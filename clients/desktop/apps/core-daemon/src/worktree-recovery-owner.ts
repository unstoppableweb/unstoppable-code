import { randomUUID } from 'node:crypto';
import {
  CanopyOperationError,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import type { PipelineOwnerChannel } from '@canopy/core-runtime/node/pipeline';
import {
  WORKER_PIPELINE_OWNER_SERVED_REVISIONS,
  type WorkerPipelineOwnerRequest,
  type WorkerPipelineOwnerResult,
} from '@canopy/protocol/canopy-core';

type RecoveryRequest = Extract<
  WorkerPipelineOwnerRequest,
  {
    action: `owner.worktree.recovery.${string}`;
  }
>;

export function recoveryOwnerUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message: 'Archive recovery requires the reviewing desktop.',
    retry: { kind: 'never' },
  });
}

// A reviewed mutation belongs to the original owner epoch. Never reissue it
// to a replacement or interpret a lost response as permission to run locally.
export async function requestRecoveryEffect(
  owner: PipelineOwnerChannel,
  context: CanopyHandlerContext,
  request: RecoveryRequest,
): Promise<WorkerPipelineOwnerResult> {
  const { deadlineAt } = context.metadata;
  const remaining = deadlineAt ? Date.parse(deadlineAt) - Date.now() : 0;
  if (
    !deadlineAt ||
    remaining <= 0 ||
    context.signal.aborted ||
    !owner.ownerSubscribed() ||
    !owner.broker.servesOwner(
      request.action,
      WORKER_PIPELINE_OWNER_SERVED_REVISIONS[request.action],
    )
  )
    throw recoveryOwnerUnavailable();

  const epoch = new AbortController();
  const unsubscribe = owner.onOwnerEpochEnd(() => epoch.abort());
  const signal = AbortSignal.any([
    context.signal,
    epoch.signal,
    AbortSignal.timeout(Math.min(remaining, 300_000)),
  ]);
  try {
    const { result } = await owner.broker.raiseOwner(
      {
        requestId: randomUUID(),
        executionId: 'core:worktree-recovery',
        jobId: '_run',
        stepId: '_run',
        childExecutionId: null,
        attempt: 0,
        iteration: 0,
        owner: null,
        deadlineAt,
        request,
      },
      signal,
    );
    if (signal.aborted || result.status !== 'owner')
      throw recoveryOwnerUnavailable();
    const value = result.value;
    if (
      (value.kind === 'worktree.recovery.finish' ||
        value.kind === 'worktree.recovery.resolve' ||
        value.kind === 'worktree.recovery.setAside') &&
      (!('operationId' in value.result) ||
        value.result.operationId === request.params.operationId)
    )
      return value;
    throw recoveryOwnerUnavailable();
  } catch {
    throw recoveryOwnerUnavailable();
  } finally {
    unsubscribe();
  }
}
