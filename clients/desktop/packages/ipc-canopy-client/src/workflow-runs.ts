import {
  createKeyedReads,
  type ChatWorkflowAgentTranscriptRead,
  type ChatWorkflowRunClient,
  type ChatWorkflowRunRead,
  type KeyedReads,
} from '@canopy/app-core';
import { CHANNEL_UNAVAILABLE_CODE } from '@canopy/protocol/remote-control';
import {
  REMOTE_IPC_CHANNELS,
  type RemoteIpcChannel,
} from '@canopy/protocol/remote-control/channels';
import { parseWorkflowRunReply } from '@canopy/protocol/remote-control/workflow-run-reply';
import {
  REMOTE_IPC_UNAUTHORIZED_CODE,
  type ChannelClient,
} from './channel-client';
import { anyReply } from './decoders';

const UNSUPPORTED: ChatWorkflowRunRead = { kind: 'unsupported' };

export const WORKFLOW_RUN_READ_TIMEOUT_MS = 20_000;

const BUSY = Symbol('busy');

async function timedInvoke(
  channels: ChannelClient,
  reads: KeyedReads<unknown>,
  channel: RemoteIpcChannel,
  request: unknown,
): Promise<unknown> {
  const withDeadline = channels.invokeWithDeadline?.bind(channels);
  if (withDeadline === undefined)
    return channels.invoke(channel, anyReply<unknown>(), request);
  const reply = await reads.read(
    `${channel}\u0000${JSON.stringify(request)}`,
    (onSettled) =>
      withDeadline(
        channel,
        anyReply<unknown>(),
        { expiresAt: Date.now() + WORKFLOW_RUN_READ_TIMEOUT_MS, onSettled },
        request,
      ),
    BUSY,
  );
  if (reply === BUSY) throw new Error(`"${channel}" is still out.`);
  return reply;
}

function isRefused(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error))
    return false;
  return (
    error.code === CHANNEL_UNAVAILABLE_CODE ||
    error.code === REMOTE_IPC_UNAUTHORIZED_CODE
  );
}

function transcriptLines(reply: unknown): readonly string[] | null {
  if (typeof reply !== 'object' || reply === null || !('lines' in reply))
    return null;
  const { lines } = reply;
  return Array.isArray(lines) &&
    lines.every((line): line is string => typeof line === 'string')
    ? lines
    : null;
}

export function createChannelWorkflowRunClient(
  channels: ChannelClient,
  supported: () => boolean,
  agentsSupported?: () => boolean,
): ChatWorkflowRunClient {
  const reads = createKeyedReads<unknown>();
  return {
    ...(agentsSupported === undefined
      ? {}
      : {
          agentTranscripts: {
            supports: (): boolean => agentsSupported(),
            async read(
              scope,
              runId,
              agentId,
            ): Promise<ChatWorkflowAgentTranscriptRead> {
              if (!agentsSupported()) return { kind: 'unsupported' };
              let reply: unknown;
              try {
                reply = await timedInvoke(
                  channels,
                  reads,
                  REMOTE_IPC_CHANNELS.activityReadChatWorkflowAgentTranscript,
                  {
                    projectId: scope.workspaceId,
                    worktreeId: scope.worktreeId,
                    chatId: scope.chatId,
                    runId,
                    agentId,
                  },
                );
              } catch (error) {
                return isRefused(error)
                  ? { kind: 'unsupported' }
                  : { kind: 'failed' };
              }
              const lines = transcriptLines(reply);
              return lines === null
                ? { kind: 'failed' }
                : { kind: 'transcript', lines };
            },
          },
        }),
    supports: (): boolean => supported(),
    async read(scope, runId): Promise<ChatWorkflowRunRead> {
      if (!supported()) return UNSUPPORTED;
      let reply: unknown;
      try {
        reply = await timedInvoke(
          channels,
          reads,
          REMOTE_IPC_CHANNELS.activityReadChatWorkflowRun,
          {
            projectId: scope.workspaceId,
            worktreeId: scope.worktreeId,
            chatId: scope.chatId,
            runId,
          },
        );
      } catch (error) {
        return isRefused(error) ? UNSUPPORTED : { kind: 'failed' };
      }
      return {
        kind: 'run',
        run: reply === null ? null : parseWorkflowRunReply(reply),
      };
    },
  };
}
