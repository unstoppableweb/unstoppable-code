/**
 * A chat's workflow run over `activity:read-chat-workflow-run` (CAN-9286),
 * for a controller that reads it from the computer the run is on. The
 * request carries only the chat's ids and the run id; the computer finds the
 * run in that chat's own launch receipt. The reply is validated against the
 * same schema a paired desktop uses. Reads resolve and never reject.
 */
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

/**
 * A run or agent transcript read the computer hasn't answered by then fails,
 * and its request leaves the transport's queue (CAN-9494).
 */
export const WORKFLOW_RUN_READ_TIMEOUT_MS = 20_000;

const BUSY = Symbol('busy');

/**
 * One call per identical request until that call has ended: a read made
 * while an earlier one is still out on the computer, after timing out here,
 * fails unsent rather than queueing behind it. A transport without
 * deadlines keeps no key and invokes as before (CAN-9494 K15).
 */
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

/** The channel was refused: by this controller's list or by the host. */
function isRefused(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error))
    return false;
  return (
    error.code === CHANNEL_UNAVAILABLE_CODE ||
    error.code === REMOTE_IPC_UNAUTHORIZED_CODE
  );
}

/**
 * A workflow agent's transcript as the computer sent it: lines of text only.
 * Anything else is not a transcript, so the read fails closed and the card
 * keeps the agent's result preview.
 */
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
  /** Whether the computer's open session announced the read, at call time. */
  supported: () => boolean,
  /** Whether it also announced the agent transcript read, at call time. */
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
