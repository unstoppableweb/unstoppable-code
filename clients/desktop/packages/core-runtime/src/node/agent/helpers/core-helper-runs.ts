import {
  WORKER_AGENT_HELPER_FAILED_CODE,
  WORKER_AGENT_HELPER_FAILED_MESSAGE,
  WorkerAgentHelperRunResultSchema,
  type CanopyErrorPayload,
  type OperationFailure,
  type OperationOrigin,
  type OperationOwner,
  type WorkerAgentHelperRunParams,
  type WorkerAgentHelperRunResult,
  type WorkerAgentHelperUsage,
} from '@canopy/protocol/canopy-core';

import type { LocalWorkerExecution } from '../../operations/local-worker';
import type { OperationServicePort } from '../../operations/service';

export const CORE_HELPER_RUN_KIND = 'core.helper.run';
export const WORKER_AGENT_HELPER_RUN = 'worker.agent.helper.run';

/*
 * CAN-9907: Electron main and core-daemon both run helpers on one operation
 * ledger, and each process claims the kinds it runs. core-daemon records its
 * helper runs under kinds of its own, so neither claim refuses the other: one
 * claimant per kind. Readers of helper runs (listing, retention, display)
 * read every kind in {@link CORE_HELPER_RUN_KINDS}.
 */
export const CORE_HELPER_DAEMON_RUN_KIND = 'core.helper.daemonRun';
/** The recorded kind of core-daemon's `worker.agent.helper.run` dispatch. */
export const WORKER_AGENT_HELPER_DAEMON_RUN_KIND =
  'worker.agent.helper.daemonRun';
/** Every root kind a helper run is recorded under. */
export const CORE_HELPER_RUN_KINDS: readonly string[] = Object.freeze([
  CORE_HELPER_RUN_KIND,
  CORE_HELPER_DAEMON_RUN_KIND,
]);

/** The domain and root kind one process records its helper runs under. */
export interface CoreHelperRunRecording {
  readonly domain: string;
  readonly rootKind: string;
}

/** Electron main's helper runs; the default. */
export const MAIN_HELPER_RUN_RECORDING: CoreHelperRunRecording = Object.freeze({
  domain: 'core.helper',
  rootKind: CORE_HELPER_RUN_KIND,
});
/** core-daemon's helper runs. */
export const DAEMON_HELPER_RUN_RECORDING: CoreHelperRunRecording =
  Object.freeze({
    domain: 'core.helper.daemon',
    rootKind: CORE_HELPER_DAEMON_RUN_KIND,
  });

const HELPER_FAILED: CanopyErrorPayload = {
  kind: 'internal',
  code: WORKER_AGENT_HELPER_FAILED_CODE,
  message: WORKER_AGENT_HELPER_FAILED_MESSAGE,
  retry: { kind: 'never' },
};
const OUTCOME_UNKNOWN: CanopyErrorPayload = {
  kind: 'unavailable',
  code: 'core.delegation.outcomeUnknown',
  message: 'The local worker did not report how this helper run ended.',
  retry: { kind: 'never' },
};

function isPlaneQualifiedCode(
  code: string,
): code is `core.${string}.${string}` | `worker.${string}.${string}` {
  return /^(core|worker)\.[^.]+\..+$/.test(code);
}

function toErrorPayload(failure: OperationFailure): CanopyErrorPayload {
  const { code, ...rest } = failure;
  return code !== undefined && isPlaneQualifiedCode(code)
    ? { ...rest, code }
    : rest;
}

export interface CoreHelperRunRequest {
  params: WorkerAgentHelperRunParams;
  origin: OperationOrigin;
  owner: OperationOwner;
}

export interface CoreHelperRunOptions {
  signal?: AbortSignal;
  cancelledBy?: string;
}

export type CoreHelperRunResult =
  | {
      status: 'succeeded';
      helperRunId: string;
      operationId: string;
      result: Extract<WorkerAgentHelperRunResult, { status: 'succeeded' }>;
    }
  | {
      status: 'failed';
      helperRunId: string;
      operationId: string;
      error: CanopyErrorPayload;
      usage: WorkerAgentHelperUsage | null;
    }
  | {
      status: 'cancelled';
      helperRunId: string;
      operationId: string;
      usage: WorkerAgentHelperUsage | null;
    };

export class CoreHelperRuns {
  private readonly recording: CoreHelperRunRecording;

  constructor(
    private readonly options: {
      operations: OperationServicePort;
      localWorker: LocalWorkerExecution;
      /** Where this process records its runs; Electron main's by default. */
      recording?: CoreHelperRunRecording;
    },
  ) {
    this.recording = options.recording ?? MAIN_HELPER_RUN_RECORDING;
    options.operations.registerDomain({
      domain: this.recording.domain,
      kinds: [this.recording.rootKind],
      restartClass: 'lost',
      cancel: () => Promise.resolve('requested'),
    });
  }

  async run(
    request: CoreHelperRunRequest,
    runOptions: CoreHelperRunOptions = {},
  ): Promise<CoreHelperRunResult> {
    const { operations, localWorker } = this.options;
    const { params } = request;
    const {
      workspaceId,
      worktreeId,
      chatId,
      executionId,
      repoId,
      authorityId,
    } = params.scope;
    const { operation: parent } = await operations.admit({
      kind: this.recording.rootKind,
      status: 'running',
      origin: request.origin,
      owner: request.owner,
      scope: {
        ...(workspaceId !== undefined ? { workspaceId } : {}),
        ...(worktreeId !== undefined ? { worktreeId } : {}),
        ...(chatId !== undefined ? { chatId } : {}),
        ...(executionId !== undefined ? { executionId } : {}),
        ...(repoId !== undefined ? { repoId } : {}),
      },
      ...(authorityId !== undefined ? { authorityId } : {}),
    });
    const base = {
      helperRunId: params.helperRunId,
      operationId: parent.operationId,
    };
    const onAbort = (): void => {
      void operations
        .cancel(parent.operationId, {
          reason: 'The caller stopped this helper run.',
          requestedBy: runOptions.cancelledBy ?? 'core',
        })
        .catch(() => undefined);
    };
    const { signal } = runOptions;
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const dispatched = await localWorker.dispatch({
        parentOperationId: parent.operationId,
        operation: WORKER_AGENT_HELPER_RUN,
        params,
        idempotencyKey: params.helperRunId,
      });
      const parsed = WorkerAgentHelperRunResultSchema.safeParse(
        dispatched.result,
      );
      if (dispatched.operation.status === 'completed' && parsed.success) {
        const result = parsed.data;
        if (result.status === 'succeeded') {
          await operations.finishOrRecord(parent.operationId, {
            status: 'completed',
            outcome: result,
          });
          return { ...base, status: 'succeeded', result };
        }
        if (result.status === 'failed') {
          await operations.finishOrRecord(parent.operationId, {
            status: 'failed',
            error: HELPER_FAILED,
          });
          return {
            ...base,
            status: 'failed',
            error: HELPER_FAILED,
            usage: result.usage,
          };
        }
      }
      if (
        dispatched.operation.status === 'cancelled' ||
        (dispatched.operation.status === 'completed' &&
          parsed.success &&
          parsed.data.status === 'cancelled')
      ) {
        await operations.finishOrRecord(parent.operationId, {
          status: 'cancelled',
        });
        return {
          ...base,
          status: 'cancelled',
          usage: parsed.success ? parsed.data.usage : null,
        };
      }
      const error = dispatched.operation.error
        ? toErrorPayload(dispatched.operation.error)
        : OUTCOME_UNKNOWN;
      await operations.finishOrRecord(parent.operationId, {
        status: 'failed',
        error,
      });
      return { ...base, status: 'failed', error, usage: null };
    } catch (error) {
      const current = await operations
        .get(parent.operationId)
        .catch(() => null);
      if (signal?.aborted || current?.cancellation) {
        await operations.finishOrRecord(parent.operationId, {
          status: 'cancelled',
        });
        return { ...base, status: 'cancelled', usage: null };
      }
      await operations.finishOrRecord(parent.operationId, {
        status: 'failed',
        error: {
          kind: 'internal',
          message: 'This helper run could not be dispatched.',
          retry: { kind: 'never' },
        },
      });
      throw error;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }
}
