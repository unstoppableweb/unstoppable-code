import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  canopyCapabilityUnavailableError,
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type { SubagentExecutionWorker } from '@canopy/core-runtime/node/agent/turns';
import {
  WorkerAgentSubagentRunParamsSchema,
  type WorkerAgentSubagentRunParams,
} from '@canopy/protocol/canopy-core/worker/agent-subagent-run';
import {
  WorkerAgentSubagentRunResultSchema,
  type WorkerAgentSubagentRunResult,
} from '@canopy/protocol/canopy-core';
import type { AgentRunRequest } from '@canopy/desktop-shared/node/delegation';
import { daemonServesSubagent } from '@canopy/protocol/canopy-core/worker/agent-subagent-dispatch';
import type { ElectronDaemonOwnerClient } from './electron-daemon-owner';
import { daemonLaunchedTurnModel } from './daemon-launched-turns';

export const DAEMON_SUBAGENT_RUN_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const RUN = 'worker.agent.subagent.run';

/**
 * CAN-9909: whether this child goes to the daemon, decided before anything
 * starts by the shape rule the daemon's admission shares
 * (daemonServesSubagent). Its parent must be the chat's daemon-launched turn.
 * The daemon's liveness and journal checks are not visible here: a child that
 * fails them fails typed. Any other child runs on its runner's existing path;
 * a child sent here is never re-run elsewhere.
 */
export function routesSubagentToDaemon(
  request: Pick<
    AgentRunRequest,
    'parent' | 'route' | 'task' | 'resumeSessionId' | 'surface'
  > & { readonly transcriptStream?: unknown },
  platform: () => PlatformOperatingSystem = hostPlatformOperatingSystem,
): boolean {
  const { parent } = request;
  if (
    !DAEMON_SUBAGENT_RUN_PLATFORMS[platform()] ||
    request.transcriptStream !== undefined ||
    (request.surface !== undefined && request.surface !== 'worktree-chat') ||
    parent.depth !== 0 ||
    !parent.userMessageId
  )
    return false;
  const model = daemonLaunchedTurnModel(
    {
      workspaceId: parent.projectId,
      worktreeId: parent.worktreeId,
      chatId: parent.chatId,
    },
    parent.userMessageId,
  );
  return model !== undefined && daemonServesSubagent(request, model);
}

interface SubagentClient {
  instruction(
    name: typeof RUN,
    params: WorkerAgentSubagentRunParams,
    options: {
      signal: AbortSignal;
      metadata: { idempotencyKey: string };
    },
  ): Promise<unknown>;
}

function offersRuns(
  client: ElectronDaemonOwnerClient,
): client is ElectronDaemonOwnerClient & SubagentClient {
  return client.manifest.has('operations', RUN);
}

async function connect(): Promise<SubagentClient> {
  const { getDaemonPipelineOwnerClient } =
    await import('./electron-daemon-owner');
  const owner = await getDaemonPipelineOwnerClient();
  if (!offersRuns(owner)) throw canopyCapabilityUnavailableError();
  return owner;
}

/** Only the proven owner can redeem a broker dispatch. A lost reply never starts a second child. */
export function createDaemonSubagentRunRoute(
  getClient: () => Promise<SubagentClient> = connect,
  platform: () => PlatformOperatingSystem = hostPlatformOperatingSystem,
): SubagentExecutionWorker {
  return {
    async run(params, signal): Promise<WorkerAgentSubagentRunResult> {
      const parsed = WorkerAgentSubagentRunParamsSchema.safeParse(params);
      if (!parsed.success || !parsed.data.delegationRef)
        throw canopyCapabilityUnavailableError();
      const { subagentRunId } = parsed.data;
      if (signal.aborted) return { subagentRunId, status: 'cancelled' };
      let client: SubagentClient | undefined;
      try {
        if (!DAEMON_SUBAGENT_RUN_PLATFORMS[platform()])
          throw canopyCapabilityUnavailableError();
        client = await getClient();
        if (signal.aborted) return { subagentRunId, status: 'cancelled' };
        const reply = await client.instruction(RUN, parsed.data, {
          metadata: {
            idempotencyKey: parsed.data.cancel
              ? `cancel:${subagentRunId}`
              : subagentRunId,
          },
          signal,
        });
        const result = WorkerAgentSubagentRunResultSchema.safeParse(reply);
        if (result.success && result.data.subagentRunId === subagentRunId)
          return result.data;
      } catch (error) {
        if (error instanceof CanopyOperationError) throw error;
        if (
          error instanceof CanopyClientError &&
          error.payload.code === 'worker.agent.runLaunchUnavailable'
        )
          throw new CanopyOperationError(error.payload);
      }
      // A lost or malformed reply may hide a child that still runs: ask the
      // daemon to stop it, best effort, before settling this run failed.
      if (client && !parsed.data.cancel)
        void client
          .instruction(
            RUN,
            { ...parsed.data, cancel: true },
            {
              metadata: { idempotencyKey: `cancel:${subagentRunId}` },
              signal: new AbortController().signal,
            },
          )
          .catch(() => undefined);
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'The background service did not confirm the subagent run.',
        retry: { kind: 'never' },
      });
    },
  };
}
