import { randomUUID } from 'node:crypto';
import {
  OperationOwnerCancelUnavailableError,
  type OperationOwnerCancelAnswer,
  type OperationOwnerCancelPort,
} from '@canopy/core-runtime/node/operations';
import type { PipelineOwnerChannel } from '@canopy/core-runtime/node/pipeline';
import { WORKER_PIPELINE_OWNER_SERVED_REVISIONS } from '@canopy/protocol/canopy-core';

export const OPERATION_OWNER_CANCEL_SCOPE = 'core:operation-ledger';
export const OPERATION_OWNER_CANCEL_ACTION = 'owner.operation.cancel';
const OPERATION_OWNER_CANCEL_REVISION =
  WORKER_PIPELINE_OWNER_SERVED_REVISIONS[OPERATION_OWNER_CANCEL_ACTION];

export const OPERATION_OWNER_CANCEL_WAIT_MS = 15_000;

export interface DaemonOperationOwnerCancelOptions {
  readonly owner: Pick<PipelineOwnerChannel, 'broker' | 'ownerSubscribed'>;
  readonly waitMs?: number;
  readonly timeout?: (ms: number) => AbortSignal;
  readonly now?: () => number;
}

function unavailable(message: string): OperationOwnerCancelUnavailableError {
  return new OperationOwnerCancelUnavailableError(message);
}

export function createDaemonOperationOwnerCancel(
  options: DaemonOperationOwnerCancelOptions,
): OperationOwnerCancelPort {
  const { owner } = options;
  const waitMs = options.waitMs ?? OPERATION_OWNER_CANCEL_WAIT_MS;
  const timeout =
    options.timeout ?? ((ms: number): AbortSignal => AbortSignal.timeout(ms));
  const now = options.now ?? Date.now;
  const ready = (): boolean =>
    owner.ownerSubscribed() &&
    owner.broker.servesOwner(
      OPERATION_OWNER_CANCEL_ACTION,
      OPERATION_OWNER_CANCEL_REVISION,
    );
  return {
    ready,
    async deliver(operation, request): Promise<OperationOwnerCancelAnswer> {
      if (!ready())
        throw unavailable(
          'The desktop app that runs this operation is not connected.',
        );
      let settlement: Awaited<
        ReturnType<PipelineOwnerChannel['broker']['raiseOwner']>
      >;
      try {
        settlement = await owner.broker.raiseOwner(
          {
            requestId: randomUUID(),
            executionId: OPERATION_OWNER_CANCEL_SCOPE,
            jobId: '_operation',
            stepId: '_operation_cancel',
            childExecutionId: null,
            attempt: 0,
            iteration: 0,
            owner: null,
            deadlineAt: new Date(now() + waitMs).toISOString(),
            request: {
              action: OPERATION_OWNER_CANCEL_ACTION,
              operationId: operation.operationId,
              kind: operation.kind,
              reason: request.reason,
              requestedBy: request.requestedBy,
            },
          },
          timeout(waitMs),
        );
      } catch {
        throw unavailable(
          'The desktop app that runs this operation did not answer the cancel.',
        );
      }
      const { result } = settlement;
      if (result.status !== 'owner' || result.value.kind !== 'operation.cancel')
        throw unavailable(
          'The desktop app that runs this operation could not answer the cancel.',
        );
      const { outcome, message } = result.value;
      switch (outcome) {
        case 'cancelled':
        case 'requested':
        case 'unknown':
          return { outcome };
        case 'refused':
          return message === undefined ? { outcome } : { outcome, message };
      }
    },
  };
}
