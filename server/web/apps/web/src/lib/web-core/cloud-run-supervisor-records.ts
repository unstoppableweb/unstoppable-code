import 'server-only';
import { createHash } from 'node:crypto';
import {
  isTerminalOperationStatus,
  type DelegationLeaseReleaseReason,
  type OperationStatus,
} from '@canopy/protocol/canopy-core';
import { loggerFor } from '@/lib/logger';
import { withCloudRunId } from './cloud-run-telemetry';
import { cloudRunChildStartOf } from './cloud-run-child-start';
import {
  WEB_CORE_CLOUD_RUNNER_TARGET,
  WEB_CORE_CLOUD_RUN_LEASE_TERMS,
  cloudRunStartChild,
  cloudRunStartDispatch,
} from './cloud-run-placement';
import {
  WebCoreRunRecordError,
  WebCoreStaleLeaseEpochError,
  createWebCoreOperation,
  getWebCoreDelegation,
  getWebCoreOperation,
  grantWebCoreLeaseEpoch,
  latestWebCoreExecutionCheckpoint,
  prepareWebCoreDelegation,
  registerWebCoreExecutionTarget,
  releaseWebCoreLease,
  renewWebCoreLease,
  updateWebCoreOperation,
  type WebCoreLeaseFence,
  type WebCoreOperationView,
} from './run-records';
import type {
  CloudRunActionOutcome,
  CloudRunReleaseIntent,
} from './cloud-run-supervision';
import type {
  CloudRunIncarnationRef,
  CloudRunRecordView,
  CloudRunSupervisorLeases,
  CloudRunSupervisorRuns,
} from './cloud-run-supervisor';

const log = withCloudRunId(loggerFor('cloud-run-supervisor'));

function derivedUuid(name: string): string {
  const hex = createHash('sha256').update(name).digest('hex');
  const variant = ((parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80)
    .toString(16)
    .padStart(2, '0');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `${variant}${hex.slice(18, 20)}`,
    hex.slice(20, 32),
  ].join('-');
}

export function cloudRunDelegationId(operationId: string): string {
  return derivedUuid(
    `canopy:cloud-run:delegation:${operationId.toLowerCase()}`,
  );
}

export function cloudRunStartOperationId(operationId: string): string {
  return derivedUuid(`canopy:cloud-run:start:${operationId.toLowerCase()}`);
}

export function cloudRunIncarnationId(
  operationId: string,
  incarnation: number,
): string {
  return `${operationId.toLowerCase()}.${incarnation}`;
}

export function cloudRunLeaseFence(
  ref: Pick<CloudRunIncarnationRef, 'operationId' | 'incarnation'>,
): WebCoreLeaseFence {
  return {
    delegationId: cloudRunDelegationId(ref.operationId),
    leaseEpoch: ref.incarnation,
  };
}

const RELEASE_REASONS: Readonly<
  Record<
    CloudRunReleaseIntent,
    Exclude<DelegationLeaseReleaseReason, 'superseded'>
  >
> = {
  rollover: 'drained',
  pause: 'drained',
  park: 'drained',
  host_lost: 'executor-lost',
  cancel: 'child-terminal',
  end: 'child-terminal',
  abandon: 'revoked',
  budget: 'drained',
};

function transient(error: unknown): CloudRunActionOutcome {
  return {
    ok: false,
    error: 'transient',
    message:
      error instanceof Error ? error.message.slice(0, 256) : 'Records failed.',
  };
}

function leaseLost(error: WebCoreStaleLeaseEpochError): CloudRunActionOutcome {
  return { ok: false, error: 'lease_lost', message: error.message };
}

export interface CloudRunSupervisorRecordsDeps {
  readonly runEpoch: string;
  readonly now: () => Date;
  readonly onRenewed?: (
    ref: CloudRunIncarnationRef,
    lease: { readonly leaseEpoch: number; readonly expiresAt: Date },
  ) => void;
}

export function createCloudRunSupervisorLeases(
  deps: CloudRunSupervisorRecordsDeps,
): CloudRunSupervisorLeases {
  const renewAfterMs = WEB_CORE_CLOUD_RUN_LEASE_TERMS.renewAfterMs ?? 60_000;
  const renewAfter = (now: Date): Date =>
    new Date(now.getTime() + renewAfterMs);
  let targetRegistered = false;

  async function dispatch(operationId: string, now: Date): Promise<void> {
    if (!targetRegistered) {
      await registerWebCoreExecutionTarget(WEB_CORE_CLOUD_RUNNER_TARGET, now);
      targetRegistered = true;
    }
    const run = await getWebCoreOperation(operationId);
    if (run === null)
      throw new WebCoreRunRecordError('not_found', 'The run is gone.');
    const executionId = run.record.operationId;
    const params = { executionId };
    const { operation: child } = await createWebCoreOperation(
      cloudRunStartChild({
        operationId: executionId,
        owner: run.record.owner,
        executionId,
        params,
        childOperationId: cloudRunStartOperationId(executionId),
        now,
      }),
    );
    try {
      await prepareWebCoreDelegation(
        cloudRunStartDispatch({
          runOperationId: executionId,
          childOperationId: child.record.operationId,
          executionId,
          params,
          runEpoch: deps.runEpoch,
          delegationId: cloudRunDelegationId(executionId),
          now,
        }),
      );
    } catch (error) {
      if (
        (await getWebCoreDelegation(cloudRunDelegationId(executionId))) === null
      )
        throw error;
    }
  }

  return {
    async begin(operationId, incarnation) {
      const now = deps.now();
      try {
        const delegationId = cloudRunDelegationId(operationId);
        let held = await getWebCoreDelegation(delegationId);
        if (held === null) {
          await dispatch(operationId, now);
          held = await getWebCoreDelegation(delegationId);
        }
        if (held === null) return transient(new Error('No delegation.'));
        let epoch = held.lease.record.leaseEpoch ?? 1;
        let expiresAt = held.lease.record.expiresAt;
        while (epoch < incarnation) {
          const granted = await grantWebCoreLeaseEpoch({
            delegationId,
            expectedEpoch: epoch,
            terms: WEB_CORE_CLOUD_RUN_LEASE_TERMS,
            runEpoch: deps.runEpoch,
            now,
          });
          epoch = granted.record.leaseEpoch ?? epoch + 1;
          expiresAt = granted.record.expiresAt;
        }
        if (epoch > incarnation)
          return transient(
            new Error(
              `The delegation is at epoch ${epoch}, past ${incarnation}.`,
            ),
          );
        return {
          ok: true,
          incarnationId: cloudRunIncarnationId(operationId, incarnation),
          leaseRenewAt: renewAfter(now),
          ...(expiresAt === null || expiresAt === undefined
            ? {}
            : { leaseExpiresAt: new Date(expiresAt) }),
        };
      } catch (error) {
        if (error instanceof WebCoreStaleLeaseEpochError)
          return transient(error);
        if (
          error instanceof WebCoreRunRecordError &&
          (error.code === 'not_found' || error.code === 'conflict')
        )
          return {
            ok: false,
            error: 'refused',
            message: error.message,
          };
        return transient(error);
      }
    },

    async renew(ref) {
      const now = deps.now();
      try {
        const lease = await renewWebCoreLease(
          cloudRunLeaseFence(ref),
          deps.runEpoch,
          now,
        );
        const expiresAt = lease.record.expiresAt;
        if (expiresAt !== null && expiresAt !== undefined)
          deps.onRenewed?.(ref, {
            leaseEpoch: ref.incarnation,
            expiresAt: new Date(expiresAt),
          });
        return {
          ok: true,
          leaseRenewAt: renewAfter(now),
          ...(expiresAt === null || expiresAt === undefined
            ? {}
            : { leaseExpiresAt: new Date(expiresAt) }),
        };
      } catch (error) {
        if (error instanceof WebCoreStaleLeaseEpochError)
          return leaseLost(error);
        return transient(error);
      }
    },

    async end(ref, intent) {
      try {
        await releaseWebCoreLease(
          cloudRunLeaseFence(ref),
          RELEASE_REASONS[intent],
          deps.now(),
        );
        return { ok: true };
      } catch (error) {
        if (error instanceof WebCoreStaleLeaseEpochError) return { ok: true };
        return transient(error);
      }
    },
  };
}

async function delegatedParentEnded(
  run: WebCoreOperationView,
): Promise<boolean> {
  const start = cloudRunChildStartOf(run);
  if (start?.child.placement !== 'own_sandbox') return false;
  for (const id of new Set([
    run.record.parentOperationId ?? start.child.parentExecutionId,
    start.child.hostExecutionId ?? start.child.rootExecutionId,
  ])) {
    const parent = await getWebCoreOperation(id);
    if (parent === null || isTerminalOperationStatus(parent.record.status))
      return true;
  }
  return false;
}

export interface CloudRunResumeRequests {
  pending(operationId: string): Promise<boolean>;
}

export function createCloudRunSupervisorRuns(deps: {
  readonly now: () => Date;
  readonly resumes: CloudRunResumeRequests;
  readonly release: (operationId: string) => Promise<readonly string[]>;
  readonly endChildren?: (operationId: string) => Promise<void>;
}): CloudRunSupervisorRuns {
  return {
    async read(operationId): Promise<CloudRunRecordView | null> {
      const run = await getWebCoreOperation(operationId);
      if (run === null) return null;
      return {
        status: run.record.status,
        cancelRequested:
          (run.record.cancellation !== undefined &&
            run.record.cancellation !== null) ||
          (await delegatedParentEnded(run)),
        resumeRequested: await deps.resumes.pending(operationId),
        checkpointed:
          (await latestWebCoreExecutionCheckpoint(operationId)) !== null,
      };
    },

    async record(operationId, change) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const run = await getWebCoreOperation(operationId);
          if (run === null) return { ok: true };
          if (isTerminalOperationStatus(run.record.status)) return { ok: true };
          const status: OperationStatus = change.status;
          await updateWebCoreOperation({
            operationId,
            expectedRevision: run.record.revision,
            status,
            statusReason: change.reason,
            ...(status === 'failed' &&
            change.message !== undefined &&
            change.message !== null
              ? {
                  error: {
                    kind: 'failed_precondition',
                    message: change.message,
                    retry: { kind: 'never' },
                  },
                }
              : {}),
            now: deps.now(),
          });
          return { ok: true };
        } catch (error) {
          if (
            attempt === 0 &&
            error instanceof WebCoreRunRecordError &&
            error.code === 'conflict'
          )
            continue;
          return transient(error);
        }
      }
      return transient(new Error('The run kept changing.'));
    },

    async finish(operationId) {
      let childrenFailed: unknown = null;
      try {
        await deps.endChildren?.(operationId);
      } catch (error) {
        childrenFailed = error ?? new Error('Ending child runs failed.');
      }
      try {
        const admitted = await deps.release(operationId);
        if (admitted.length > 0)
          log.info('cloud_run_supervisor.admitted', {
            operationId,
            admitted: admitted.length,
          });
      } catch (error) {
        return transient(error);
      }
      return childrenFailed === null ? { ok: true } : transient(childrenFailed);
    },
  };
}
