// ---------------------------------------------------------------------------
// Where a cloud run is placed, as the web core records it (CAN-6214, plan
// CP-21; ADR 31).
//
// A cloud run's start goes to a `cloud_sandbox_worker` target
// (`execution-targets.yaml`) as desktop's goes to its in-process worker: a
// `worker.pipeline.execution.start` child operation of the run, a keyed
// delegation whose executor key is its own id and whose idempotency key is
// the execution id, and a delegation lease. Only the placement differs: the
// target's descriptors, the activation the sandbox receives at bootstrap,
// and a renewed lease with an epoch. The run supervisor (CP-19) records a
// dispatch with these; the delegation and placement records then pass the
// field-for-field equality check against desktop's
// (`delegationPlacementDifferences`, ADR 23), which the cloud run placement
// golden asserts.
// ---------------------------------------------------------------------------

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

/** The execution target a cloud run runs on. */
export const WEB_CORE_CLOUD_RUNNER_TARGET: ExecutionTargetRegistration = {
  targetId: 'cloud_sandbox_worker',
  catalogKind: 'cloud',
  profile: 'worker',
  leaseBinding: 'http',
  activationDelivery: 'bootstrap-injection',
};

/**
 * A cloud run's lease terms: renewed by the primary, and long enough to
 * outlast the relay outage a runner must survive (CP-11, five minutes).
 * CP-19 tunes them.
 */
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

/** The start's child operation under its run, as desktop's ledger records it. */
export function cloudRunStartChild(run: {
  readonly operationId: string;
  readonly owner: OperationOwner;
  readonly executionId: string;
  /** The start params, which the receipt's fingerprint covers. */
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
    // Keyed by the execution id, as the dispatch is, once per run.
    receipt: {
      caller: run.operationId,
      idempotencyKey: run.executionId,
      fingerprint: sha256(run.params).slice('sha256:'.length),
    },
    ...(run.now === undefined ? {} : { now: run.now }),
  };
}

/** The start's delegation, keyed and placed on the cloud runner target. */
export function cloudRunStartDispatch(input: {
  readonly runOperationId: string;
  readonly childOperationId: string;
  readonly executionId: string;
  /** The start params the runner receives at bootstrap. */
  readonly params: unknown;
  /** The web core pod granting the first lease epoch. */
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
      // As desktop's local worker keys the executor: by the delegation.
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
