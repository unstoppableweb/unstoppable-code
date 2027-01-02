import { randomUUID } from 'node:crypto';
import { daemonRunsStepsForItself } from './daemon-agent-custody';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { CLAUDE_WORKER_NETWORK_ENV } from '@canopy/core-runtime/node/agent/claude-worker-launch/env';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CoreAgentClaudeWorkerCancelParamsSchema,
  CoreAgentClaudeWorkerCancelResultSchema,
  CoreAgentClaudeWorkerEventsItemSchema,
  CoreAgentClaudeWorkerGetParamsSchema,
  CoreAgentClaudeWorkerGetResultSchema,
  CoreAgentClaudeWorkerListParamsSchema,
  CoreAgentClaudeWorkerListResultSchema,
  CoreAgentClaudeWorkerRetryParamsSchema,
  CoreAgentClaudeWorkerRetryResultSchema,
  CoreAgentClaudeWorkerStageParamsSchema,
  CoreAgentClaudeWorkerStageResultSchema,
  WorkerAgentClaudeWorkerResultParamsSchema,
  WorkerAgentClaudeWorkerResultSchema,
  WorkerAgentClaudeWorkerRunParamsSchema,
  WorkerAgentClaudeWorkerRunResultSchema,
  type CoreAgentClaudeWorkerCancelParams,
  type CoreAgentClaudeWorkerCancelResult,
  type CoreAgentClaudeWorkerEventsItem,
  type CoreAgentClaudeWorkerGetParams,
  type CoreAgentClaudeWorkerGetResult,
  type CoreAgentClaudeWorkerListParams,
  type CoreAgentClaudeWorkerListResult,
  type CoreAgentClaudeWorkerRetryParams,
  type CoreAgentClaudeWorkerRetryResult,
  type CoreAgentClaudeWorkerStageParams,
  type CoreAgentClaudeWorkerStageResult,
  type WorkerAgentClaudeWorkerResult,
} from '@canopy/protocol/canopy-core';
import { isAdmittedAnotherBuildDaemon } from './electron-daemon-access';
import {
  ensureDaemonAgentOwnerSettlement,
  getDaemonPipelineOwnerClient,
  type ElectronDaemonOwnerClient,
} from './electron-daemon-owner';

const STAGE = 'core.agent.claudeWorker.stage';
const CANCEL = 'core.agent.claudeWorker.cancel';
const GET = 'core.agent.claudeWorker.get';
const LIST = 'core.agent.claudeWorker.list';
const RETRY = 'core.agent.claudeWorker.retry';
const EVENTS = 'core.agent.claudeWorker.events';
const RUN = 'worker.agent.claudeWorker.run';
const RESULT = 'worker.agent.claudeWorker.result';
const RESULT_WAIT_SLICE_MS = 5_000;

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
  list(
    params?: CoreAgentClaudeWorkerListParams,
    options?: { readonly signal?: AbortSignal },
  ): Promise<CoreAgentClaudeWorkerListResult>;
  retry(
    params: CoreAgentClaudeWorkerRetryParams,
    options?: {
      readonly idempotencyKey?: string;
    },
  ): Promise<CoreAgentClaudeWorkerRetryResult>;
  subscribeEvents(
    onItem: (item: CoreAgentClaudeWorkerEventsItem) => void,
    options?: {
      readonly onEnd?: () => void;
      readonly signal?: AbortSignal;
    },
  ): Promise<{ close(): void }>;
}

export type DaemonClaudeWorkerRunnerClient = Pick<
  ElectronDaemonOwnerClient,
  'instruction' | 'query' | 'openStream'
> & {
  readonly runtime?: Pick<ElectronDaemonOwnerClient['runtime'], 'agentCustody'>;
  readonly identity?: ElectronDaemonOwnerClient['identity'];
};

function hasNetworkSettings(): boolean {
  return Object.entries(process.env).some(
    ([name, value]) =>
      Boolean(value) &&
      (CLAUDE_WORKER_NETWORK_ENV.includes(name) ||
        CLAUDE_WORKER_NETWORK_ENV.includes(name.toUpperCase())),
  );
}

function requireWorkerService(client: DaemonClaudeWorkerRunnerClient): void {
  if (daemonRunsStepsForItself(client))
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message:
        'This app does not start workers on a background service that uses its own login.',
      retry: { kind: 'never' },
    });
  if (isAdmittedAnotherBuildDaemon(client.identity) && hasNetworkSettings())
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message:
        'The background service is from another version of the app and may not use your proxy or certificate settings. Restart the app, then try again.',
      retry: { kind: 'never' },
    });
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

function createDaemonClaudeWorkerRunnerRoute(): DaemonClaudeWorkerRunnerRoute {
  const connect = async (): Promise<DaemonClaudeWorkerRunnerClient> => {
    const os = hostPlatform();
    if (!os || !DAEMON_CLAUDE_WORKER_RUNNER_PLATFORMS[os]) {
      throw unavailable(
        'The background service Claude worker runner is unavailable on this platform.',
      );
    }
    try {
      await ensureDaemonAgentOwnerSettlement(() => true);
      return await getDaemonPipelineOwnerClient();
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
      requireWorkerService(client);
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
      requireWorkerService(client);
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

    async list(
      params = {},
      callOptions,
    ): Promise<CoreAgentClaudeWorkerListResult> {
      const parsed = CoreAgentClaudeWorkerListParamsSchema.parse(params);
      const client = await connect();
      const raw = await client.query(LIST, parsed, {
        ...(callOptions?.signal && { signal: callOptions.signal }),
      });
      return CoreAgentClaudeWorkerListResultSchema.parse(raw);
    },

    async retry(
      params,
      callOptions,
    ): Promise<CoreAgentClaudeWorkerRetryResult> {
      const parsed = CoreAgentClaudeWorkerRetryParamsSchema.parse(params);
      const client = await connect();
      requireWorkerService(client);
      const raw = await client.instruction(RETRY, parsed, {
        metadata: {
          idempotencyKey: callOptions?.idempotencyKey ?? randomUUID(),
        },
      });
      return CoreAgentClaudeWorkerRetryResultSchema.parse(raw);
    },

    async subscribeEvents(onItem, callOptions): Promise<{ close(): void }> {
      callOptions?.signal?.throwIfAborted();
      const client = await connect();
      let closed = false;
      let ended = false;
      const notifyEnd = (): void => {
        if (ended) return;
        ended = true;
        callOptions?.onEnd?.();
      };
      const stream = await client.openStream(
        EVENTS,
        {},
        {
          onFrame: (frame) => {
            if (closed) return;
            if (frame.kind === 'item') {
              const parsed = CoreAgentClaudeWorkerEventsItemSchema.safeParse(
                frame.item,
              );
              if (parsed.success) {
                onItem(parsed.data);
              }
              return;
            }
            notifyEnd();
          },
          ...(callOptions?.signal && { signal: callOptions.signal }),
        },
      );
      const close = (): void => {
        if (closed) return;
        closed = true;
        callOptions?.signal?.removeEventListener('abort', close);
        stream.close();
      };
      callOptions?.signal?.addEventListener('abort', close, { once: true });
      if (callOptions?.signal?.aborted) {
        close();
      }
      return { close };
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
