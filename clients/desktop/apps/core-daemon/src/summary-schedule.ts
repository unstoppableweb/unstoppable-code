import { randomUUID } from 'node:crypto';
import type { RuntimeModule } from '@canopy/core-runtime';
import {
  PipelineHostUnavailableError,
  type PipelineOwnerChannel,
} from '@canopy/core-runtime/node/pipeline';
import type { OperationServicePort } from '@canopy/core-runtime/node/operations';
import {
  CoreSummarySchedule,
  CORE_SUMMARY_KEYED_WRITE_OPERATIONS,
  CORE_SUMMARY_WRITE_CALLER_GRANTS,
  CORE_SUMMARY_WRITE_OPERATIONS,
  createCoreSummaryWriteModule,
  isUnsupportedSummaryWorkspace,
  type SummaryGenerationResult,
  type SummaryMode,
  type SummaryScope,
} from '@canopy/core-runtime/node/summary';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { WORKER_PIPELINE_OWNER_SERVED_REVISIONS } from '@canopy/protocol/canopy-core';

export {
  CORE_SUMMARY_KEYED_WRITE_OPERATIONS,
  CORE_SUMMARY_WRITE_CALLER_GRANTS,
  CORE_SUMMARY_WRITE_OPERATIONS,
};

const SUMMARY_OWNER_SCOPE = 'core:summary';
const SUMMARY_GENERATE_ACTION = 'owner.summary.generate';
const SUMMARY_GENERATE_REVISION =
  WORKER_PIPELINE_OWNER_SERVED_REVISIONS[SUMMARY_GENERATE_ACTION];
const SUMMARY_CHECK_ADMISSION_ACTION = 'owner.summary.checkAdmission';
const SUMMARY_CHECK_ADMISSION_REVISION =
  WORKER_PIPELINE_OWNER_SERVED_REVISIONS[SUMMARY_CHECK_ADMISSION_ACTION];
const SUMMARY_HAS_ACTIVE_TURNS_ACTION = 'owner.summary.hasActiveTurns';
const SUMMARY_HAS_ACTIVE_TURNS_REVISION =
  WORKER_PIPELINE_OWNER_SERVED_REVISIONS[SUMMARY_HAS_ACTIVE_TURNS_ACTION];
/** A worktree summary helper turn can wait behind other background helpers. */
const DEFAULT_GENERATE_DEADLINE_MS = 300_000;
const ADMISSION_CHECK_DEADLINE_MS = 15_000;
const ACTIVE_TURNS_CHECK_DEADLINE_MS = 5_000;

export interface DaemonSummaryScheduleOptions {
  readonly dataRoot: string;
  readonly authorityId: string;
  readonly operations: OperationServicePort;
  readonly owner?: Pick<
    PipelineOwnerChannel,
    'broker' | 'ownerSubscribed' | 'onOwnerChange' | 'onOwnerEpochEnd'
  >;
  readonly generateDeadlineMs?: number;
  readonly now?: () => number;
  readonly setTimer?: (
    callback: () => void,
    delayMs: number,
  ) => { cancel(): void };
}

export interface DaemonSummaryScheduleBundle {
  readonly module: RuntimeModule;
  readonly schedule: CoreSummarySchedule;
  readonly isPending: (scope: SummaryScope) => boolean;
  readonly close: () => Promise<void>;
}

/**
 * Core-daemon summary regeneration, manual refresh, automatic scheduling, and
 * cleanup cancellation bundle (CAN-9910). Owns `CoreSummarySchedule` against
 * the daemon's operation ledger and calls back to the connected desktop owner
 * over `worker.pipeline.hostRequests` (`core:summary`) to verify revocable
 * paired admission, check active turns, and run the generation helper.
 */
export function createDaemonSummaryScheduleModule(
  options: DaemonSummaryScheduleOptions,
): DaemonSummaryScheduleBundle {
  const { dataRoot, authorityId, operations, owner } = options;
  const deadlineMs = options.generateDeadlineMs ?? DEFAULT_GENERATE_DEADLINE_MS;
  const now = options.now ?? Date.now;
  let closing = false;

  const isCompatibleOwnerAttached = (): boolean =>
    !closing &&
    Boolean(
      owner?.ownerSubscribed() &&
      owner.broker.servesOwner(
        SUMMARY_GENERATE_ACTION,
        SUMMARY_GENERATE_REVISION,
      ),
    );

  const assertOwnerReady = (): void => {
    if (closing) {
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'The background service is stopping.',
        retry: { kind: 'same_idempotency_key' },
      });
    }
    if (!owner || !owner.ownerSubscribed()) {
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'The desktop app is not connected to generate summaries.',
        retry: { kind: 'same_idempotency_key' },
      });
    }
    if (
      !owner.broker.servesOwner(
        SUMMARY_GENERATE_ACTION,
        SUMMARY_GENERATE_REVISION,
      )
    ) {
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message:
          'The connected desktop app does not support daemon summary generation.',
        retry: { kind: 'never' },
      });
    }
  };

  const verifyRefreshAdmission = async (
    authorizationCheckId: string,
    signal?: AbortSignal,
  ): Promise<void> => {
    assertOwnerReady();
    if (
      !owner ||
      !owner.broker.servesOwner(
        SUMMARY_CHECK_ADMISSION_ACTION,
        SUMMARY_CHECK_ADMISSION_REVISION,
      )
    ) {
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message:
          'The connected desktop app does not support paired summary authorization checks.',
        retry: { kind: 'never' },
      });
    }
    const timeoutSignal = AbortSignal.timeout(ADMISSION_CHECK_DEADLINE_MS);
    const bound = signal
      ? AbortSignal.any([signal, timeoutSignal])
      : timeoutSignal;
    let settlement: Awaited<
      ReturnType<PipelineOwnerChannel['broker']['raiseOwner']>
    >;
    try {
      settlement = await owner.broker.raiseOwner(
        {
          requestId: randomUUID(),
          executionId: SUMMARY_OWNER_SCOPE,
          jobId: '_summary',
          stepId: '_summary_admit',
          childExecutionId: null,
          attempt: 0,
          iteration: 0,
          owner: null,
          deadlineAt: new Date(
            now() + ADMISSION_CHECK_DEADLINE_MS,
          ).toISOString(),
          request: {
            action: SUMMARY_CHECK_ADMISSION_ACTION,
            authorizationCheckId,
          },
        },
        bound,
      );
    } catch {
      if (signal?.aborted) {
        throw new CanopyOperationError({
          kind: 'cancelled',
          message: 'The summary request was cancelled.',
          retry: { kind: 'never' },
        });
      }
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'Could not confirm summary refresh authorization.',
        retry: { kind: 'same_idempotency_key' },
      });
    }
    if (signal?.aborted) {
      throw new CanopyOperationError({
        kind: 'cancelled',
        message: 'The summary request was cancelled.',
        retry: { kind: 'never' },
      });
    }
    const { result } = settlement;
    if (
      result.status !== 'owner' ||
      result.value.kind !== 'summary.checkAdmission' ||
      !result.value.authorized
    ) {
      throw new CanopyOperationError({
        kind: 'permission_denied',
        message: 'This summary refresh is no longer authorized.',
        retry: { kind: 'never' },
      });
    }
  };

  const schedule = new CoreSummarySchedule({
    operations,
    ownerId: authorityId,
    reconcileOnProcessStart: true,
  });

  schedule.registerHost({
    // Recovery runs on daemon startup before Electron's owner stream attaches;
    // keep scheduling enabled while not closing and gate execution on canStart().
    isAutomaticSchedulingEnabled: () => !closing,
    canStart: isCompatibleOwnerAttached,
    canRecoverScope: (scope) =>
      !isUnsupportedSummaryWorkspace(scope.workspaceId),
    cadence: () => 'debounce',
    hasActiveTurns: async (scope: SummaryScope): Promise<boolean> => {
      if (
        closing ||
        !owner?.ownerSubscribed() ||
        !owner.broker.servesOwner(
          SUMMARY_HAS_ACTIVE_TURNS_ACTION,
          SUMMARY_HAS_ACTIVE_TURNS_REVISION,
        )
      ) {
        return false;
      }
      try {
        const settlement = await owner.broker.raiseOwner(
          {
            requestId: randomUUID(),
            executionId: SUMMARY_OWNER_SCOPE,
            jobId: '_summary',
            stepId: '_summary_turns',
            childExecutionId: null,
            attempt: 0,
            iteration: 0,
            owner: null,
            deadlineAt: new Date(
              now() + ACTIVE_TURNS_CHECK_DEADLINE_MS,
            ).toISOString(),
            request: {
              action: SUMMARY_HAS_ACTIVE_TURNS_ACTION,
              workspaceId: scope.workspaceId,
              worktreeId: scope.worktreeId,
            },
          },
          AbortSignal.timeout(ACTIVE_TURNS_CHECK_DEADLINE_MS),
        );
        return (
          settlement.result.status === 'owner' &&
          settlement.result.value.kind === 'summary.hasActiveTurns' &&
          settlement.result.value.active
        );
      } catch {
        return false;
      }
    },
    now,
    setTimer:
      options.setTimer ??
      ((callback, delayMs): { cancel(): void } => {
        const timer = setTimeout(callback, delayMs);
        timer.unref?.();
        return {
          cancel: (): void => {
            clearTimeout(timer);
          },
        };
      }),
    async generate(
      scope: SummaryScope,
      mode: SummaryMode,
      signal: AbortSignal,
    ): Promise<SummaryGenerationResult> {
      if (signal.aborted || closing) return { result: 'cancelled' };
      if (!isCompatibleOwnerAttached() || !owner) {
        throw new PipelineHostUnavailableError();
      }
      const bound = AbortSignal.any([signal, AbortSignal.timeout(deadlineMs)]);
      let settlement: Awaited<
        ReturnType<PipelineOwnerChannel['broker']['raiseOwner']>
      >;
      try {
        settlement = await owner.broker.raiseOwner(
          {
            requestId: randomUUID(),
            executionId: SUMMARY_OWNER_SCOPE,
            jobId: '_summary',
            stepId: '_summary',
            childExecutionId: null,
            attempt: 0,
            iteration: 0,
            owner: null,
            deadlineAt: new Date(now() + deadlineMs).toISOString(),
            request: {
              action: SUMMARY_GENERATE_ACTION,
              workspaceId: scope.workspaceId,
              worktreeId: scope.worktreeId,
              mode,
            },
          },
          bound,
        );
      } catch (error) {
        if (signal.aborted || closing) return { result: 'cancelled' };
        if (!owner.ownerSubscribed()) throw new PipelineHostUnavailableError();
        throw error;
      }
      if (signal.aborted || closing) return { result: 'cancelled' };
      const { result } = settlement;
      if (
        result.status !== 'owner' ||
        result.value.kind !== 'summary.generate'
      ) {
        throw new Error(
          `Desktop owner failed request ${SUMMARY_GENERATE_ACTION}.`,
        );
      }
      const value = result.value;
      if (value.result === 'written' || value.result === 'unchanged') {
        if (!value.sourceRevision) {
          throw new Error(
            `Desktop owner ${SUMMARY_GENERATE_ACTION} omitted sourceRevision.`,
          );
        }
        return {
          result: value.result,
          sourceRevision: value.sourceRevision,
        };
      }
      return { result: value.result };
    },
    onError: (error, context) => {
      process.stderr.write(
        `${JSON.stringify({
          level: 'warn',
          message: 'summary schedule failure',
          context,
          error: error instanceof Error ? error.name : 'unknown',
        })}\n`,
      );
    },
  });

  const offOwnerChange = owner?.onOwnerChange((subscribed) => {
    if (subscribed && isCompatibleOwnerAttached()) {
      schedule.kickReady();
    }
  });
  const offOwnerEpochEnd = owner?.onOwnerEpochEnd((replaced) => {
    if (replaced) {
      queueMicrotask(() => {
        if (isCompatibleOwnerAttached()) {
          schedule.kickReady();
        }
      });
    }
  });

  const module = createCoreSummaryWriteModule({
    dataRoot,
    authorityId,
    schedule,
    assertOwnerReady,
    verifyRefreshAdmission,
  });

  return {
    module,
    schedule,
    isPending: (scope) => schedule.isPending(scope),
    close: async (): Promise<void> => {
      closing = true;
      offOwnerChange?.();
      offOwnerEpochEnd?.();
      await schedule.close();
    },
  };
}
