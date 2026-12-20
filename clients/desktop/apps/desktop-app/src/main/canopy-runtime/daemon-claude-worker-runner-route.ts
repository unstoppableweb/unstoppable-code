import { randomUUID } from 'node:crypto';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CoreAgentClaudeWorkerCancelParamsSchema,
  CoreAgentClaudeWorkerCancelResultSchema,
  CoreAgentClaudeWorkerGetParamsSchema,
  CoreAgentClaudeWorkerGetResultSchema,
  CoreAgentClaudeWorkerStageParamsSchema,
  CoreAgentClaudeWorkerStageResultSchema,
  WorkerAgentClaudeWorkerResultParamsSchema,
  WorkerAgentClaudeWorkerResultSchema,
  WorkerAgentClaudeWorkerRunParamsSchema,
  WorkerAgentClaudeWorkerRunResultSchema,
  type CoreAgentClaudeWorkerCancelParams,
  type CoreAgentClaudeWorkerCancelResult,
  type CoreAgentClaudeWorkerGetParams,
  type CoreAgentClaudeWorkerGetResult,
  type CoreAgentClaudeWorkerStageParams,
  type CoreAgentClaudeWorkerStageResult,
  type WorkerAgentClaudeWorkerResult,
} from '@canopy/protocol/canopy-core';
import {
  ensureDaemonAgentOwnerSettlement,
  getDaemonPipelineOwnerClient,
  type ElectronDaemonOwnerClient,
} from './electron-daemon-owner';

/*
 * Desktop route for the daemon Claude worker runner (CAN-9909 B4 Batch 1).
 *
 * Sends all 5 Batch 1 operations over Electron main's proven owner connection
 * (`ensureDaemonAgentOwnerSettlement` + `getDaemonPipelineOwnerClient`) so
 * the staging, run, result, get, and cancel calls share one `owning-core`
 * principal and keep B2 `claudeWorker.approval.*` settlement active on the
 * same owner subscription.
 *
 * Fails closed with typed `CanopyOperationError`: never falls back to an
 * in-process runner here. Batch 2 handles caller switchover.
 */

const STAGE = 'core.agent.claudeWorker.stage';
const CANCEL = 'core.agent.claudeWorker.cancel';
const GET = 'core.agent.claudeWorker.get';
const RUN = 'worker.agent.claudeWorker.run';
const RESULT = 'worker.agent.claudeWorker.result';
/** Longest single daemon wait; an abandoned poll holds a waiter this long. */
const RESULT_WAIT_SLICE_MS = 5_000;

/** Every desktop platform routes; Windows main is its daemon's proven owner. */
export const DAEMON_CLAUDE_WORKER_RUNNER_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export interface DaemonClaudeWorkerRunParams {
  readonly scope: {
    readonly authorityId?: string;
    readonly targetId?: string;
    readonly projectId?: string;
    readonly worktreeId?: string;
    readonly chatId?: string;
  };
  readonly workerRunId: string;
  readonly kind: string;
  readonly model?: string;
}

export interface DaemonClaudeWorkerResultParams {
  readonly scope: {
    readonly authorityId?: string;
    readonly targetId?: string;
  };
  readonly workerRunId: string;
  readonly waitMs?: number;
}

export interface DaemonClaudeWorkerRunnerRoute {
  stage(
    params: CoreAgentClaudeWorkerStageParams,
    options?: {
      readonly idempotencyKey?: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<CoreAgentClaudeWorkerStageResult>;
  run(
    params: DaemonClaudeWorkerRunParams,
    options?: {
      readonly idempotencyKey?: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<{ readonly workerRunId: string; readonly workerId: string }>;
  result(
    params: DaemonClaudeWorkerResultParams,
    options?: { readonly signal?: AbortSignal },
  ): Promise<WorkerAgentClaudeWorkerResult>;
  cancel(
    params: CoreAgentClaudeWorkerCancelParams,
    options?: { readonly signal?: AbortSignal },
  ): Promise<CoreAgentClaudeWorkerCancelResult>;
  get(
    params: CoreAgentClaudeWorkerGetParams,
    options?: { readonly signal?: AbortSignal },
  ): Promise<CoreAgentClaudeWorkerGetResult>;
}

export type DaemonClaudeWorkerRunnerClient = Pick<
  ElectronDaemonOwnerClient,
  'instruction' | 'query'
>;

export interface DaemonClaudeWorkerRunnerRouteOptions {
  readonly platform?: PlatformOperatingSystem | null;
  readonly ensureOwnerSettlement?: () => Promise<void>;
  readonly getClient?: () => Promise<DaemonClaudeWorkerRunnerClient>;
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

function unavailable(message: string, cause?: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: 'core.agent.claudeWorker.unavailable',
      message,
      retry: { kind: 'same_request', delayMs: 1_000 },
    },
    cause,
  );
}

export function createDaemonClaudeWorkerRunnerRoute(
  options: DaemonClaudeWorkerRunnerRouteOptions = {},
): DaemonClaudeWorkerRunnerRoute {
  const resolvePlatform = (): PlatformOperatingSystem | null =>
    options.platform !== undefined ? options.platform : hostPlatform();
  const ensureSettlement =
    options.ensureOwnerSettlement ??
    ((): Promise<void> => ensureDaemonAgentOwnerSettlement(() => true));
  const getClient =
    options.getClient ??
    ((): Promise<DaemonClaudeWorkerRunnerClient> =>
      getDaemonPipelineOwnerClient());

  const connect = async (): Promise<DaemonClaudeWorkerRunnerClient> => {
    const os = resolvePlatform();
    if (!os || !DAEMON_CLAUDE_WORKER_RUNNER_PLATFORMS[os]) {
      throw unavailable(
        'The background service Claude worker runner is unavailable on this platform.',
      );
    }
    try {
      await ensureSettlement();
      return await getClient();
    } catch (error) {
      if (error instanceof CanopyOperationError) throw error;
      throw unavailable(
        'The background service owner connection is unavailable.',
        error,
      );
    }
  };

  return {
    async stage(
      params,
      callOptions,
    ): Promise<CoreAgentClaudeWorkerStageResult> {
      const parsed = CoreAgentClaudeWorkerStageParamsSchema.parse(params);
      const client = await connect();
      const raw = await client.instruction(STAGE, parsed, {
        metadata: {
          idempotencyKey: callOptions?.idempotencyKey ?? randomUUID(),
        },
        ...(callOptions?.signal && { signal: callOptions.signal }),
      });
      return CoreAgentClaudeWorkerStageResultSchema.parse(raw);
    },

    async run(
      params,
      callOptions,
    ): Promise<{ readonly workerRunId: string; readonly workerId: string }> {
      const parsed = WorkerAgentClaudeWorkerRunParamsSchema.parse(params);
      const client = await connect();
      const raw = await client.instruction(RUN, parsed, {
        metadata: {
          idempotencyKey: callOptions?.idempotencyKey ?? randomUUID(),
        },
        ...(callOptions?.signal && { signal: callOptions.signal }),
      });
      return WorkerAgentClaudeWorkerRunResultSchema.parse(raw);
    },

    async result(params, callOptions): Promise<WorkerAgentClaudeWorkerResult> {
      const parsed = WorkerAgentClaudeWorkerResultParamsSchema.parse(params);
      const client = await connect();
      const signal = callOptions?.signal;
      // The control plane cannot tell the daemon that a query was abandoned,
      // so a long wait is split into short slices: an aborted poll leaves a
      // daemon waiter for at most one slice, never the whole wait.
      const deadline = Date.now() + (parsed.waitMs ?? 0);
      for (;;) {
        signal?.throwIfAborted();
        const remaining = Math.max(0, deadline - Date.now());
        const slice = Math.min(remaining, RESULT_WAIT_SLICE_MS);
        const raw = await client.query(
          RESULT,
          {
            ...parsed,
            ...(parsed.waitMs !== undefined && { waitMs: slice }),
          },
          { ...(signal && { signal }) },
        );
        const result = WorkerAgentClaudeWorkerResultSchema.parse(raw);
        if (
          (result.status !== 'queued' &&
            result.status !== 'starting' &&
            result.status !== 'running') ||
          remaining <= slice
        ) {
          return result;
        }
      }
    },

    async cancel(
      params,
      callOptions,
    ): Promise<CoreAgentClaudeWorkerCancelResult> {
      const parsed = CoreAgentClaudeWorkerCancelParamsSchema.parse(params);
      const client = await connect();
      const raw = await client.instruction(CANCEL, parsed, {
        ...(callOptions?.signal && { signal: callOptions.signal }),
      });
      return CoreAgentClaudeWorkerCancelResultSchema.parse(raw);
    },

    async get(params, callOptions): Promise<CoreAgentClaudeWorkerGetResult> {
      const parsed = CoreAgentClaudeWorkerGetParamsSchema.parse(params);
      const client = await connect();
      const raw = await client.query(GET, parsed, {
        ...(callOptions?.signal && { signal: callOptions.signal }),
      });
      return CoreAgentClaudeWorkerGetResultSchema.parse(raw);
    },
  };
}

let cachedRoute: DaemonClaudeWorkerRunnerRoute | undefined;

export function getDaemonClaudeWorkerRunner(): DaemonClaudeWorkerRunnerRoute {
  if (!cachedRoute) {
    cachedRoute = createDaemonClaudeWorkerRunnerRoute();
  }
  return cachedRoute;
}
