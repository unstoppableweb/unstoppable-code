import { createHash } from 'node:crypto';
import {
  WORKER_PIPELINE_INSTRUCTION_DEFINITIONS,
  type DelegationLeaseTerms,
  type ExecutionTargetRegistration,
  type OperationOrigin,
  type OperationOwner,
} from '@canopy/protocol/canopy-core';
import { stableStringify } from '@canopy/protocol/plans';
import type {
  WebCoreDelegationPrepare,
  WebCoreOperationCreate,
} from './run-records';

export const WEB_CORE_CLOUD_RUNNER_TARGET: ExecutionTargetRegistration = {
  targetId: 'cloud_sandbox_worker',
  catalogKind: 'cloud',
  profile: 'worker',
  leaseBinding: 'http',
  activationDelivery: 'bootstrap-injection',
};

export const WEB_CORE_CLOUD_RUN_LEASE_TERMS: DelegationLeaseTerms = {
  binding: 'http',
  signal: 'renewal',
  renewAfterMs: 60_000,
  ttlMs: 5 * 60_000,
};

const START = 'worker.pipeline.execution.start';

function sha256(value: unknown): string {
  return `sha256:${createHash('sha256').update(stableStringify(value)).digest('hex')}`;
}

export function cloudRunStartChild(run: {
  readonly operationId: string;
  readonly owner: OperationOwner;
  readonly executionId: string;
  readonly params: unknown;
  readonly childOperationId?: string;
  readonly now?: Date;
}): WebCoreOperationCreate {
  const origin: OperationOrigin = {
    kind: 'delegation',
    sourceId: run.operationId,
  };
  return {
    ...(run.childOperationId === undefined
      ? {}
      : { operationId: run.childOperationId }),
    kind: START,
    status: 'running',
    parentOperationId: run.operationId,
    scope: {
      executionId: run.executionId,
      targetId: WEB_CORE_CLOUD_RUNNER_TARGET.targetId,
    },
    owner: run.owner,
    origin,
    initiatorId: null,
    receipt: {
      caller: run.operationId,
      idempotencyKey: run.executionId,
      fingerprint: sha256(run.params).slice('sha256:'.length),
    },
    ...(run.now === undefined ? {} : { now: run.now }),
  };
}

export function cloudRunStartDispatch(input: {
  readonly runOperationId: string;
  readonly childOperationId: string;
  readonly executionId: string;
  readonly params: unknown;
  readonly runEpoch: string;
  readonly delegationId: string;
  readonly now?: Date;
}): WebCoreDelegationPrepare {
  const definition = WORKER_PIPELINE_INSTRUCTION_DEFINITIONS[START];
  return {
    parentOperationId: input.runOperationId,
    childOperationId: input.childOperationId,
    delegationId: input.delegationId,
    dispatch: {
      targetId: WEB_CORE_CLOUD_RUNNER_TARGET.targetId,
      operation: {
        name: START,
        version: definition.version,
        idempotency: definition.idempotency,
      },
      idempotencyKey: input.executionId,
      executorKey: input.delegationId,
      activation: {
        delivery: WEB_CORE_CLOUD_RUNNER_TARGET.activationDelivery,
        digest: sha256(input.params),
      },
      secrets: [],
    },
    terms: WEB_CORE_CLOUD_RUN_LEASE_TERMS,
    runEpoch: input.runEpoch,
    ...(input.now === undefined ? {} : { now: input.now }),
  };
}
