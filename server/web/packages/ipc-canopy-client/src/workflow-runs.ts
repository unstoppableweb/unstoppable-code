/**
 * A chat's workflow run over `activity:read-chat-workflow-run` (CAN-9286),
 * for a controller that reads it from the computer the run is on. The
 * request carries only the chat's ids and the run id; the computer finds the
 * run in that chat's own launch receipt. The reply is validated against the
 * same schema a paired desktop uses. Reads resolve and never reject.
 */
import type {
  ChatWorkflowRunClient,
  ChatWorkflowRunRead,
} from '@canopy/app-core';
import { CHANNEL_UNAVAILABLE_CODE } from '@canopy/protocol/remote-control';
import { REMOTE_IPC_CHANNELS } from '@canopy/protocol/remote-control/channels';
import { parseWorkflowRunReply } from '@canopy/protocol/remote-control/workflow-run-reply';
import {
  REMOTE_IPC_UNAUTHORIZED_CODE,
  type ChannelClient,
} from './channel-client';
import { anyReply } from './decoders';

const UNSUPPORTED: ChatWorkflowRunRead = { kind: 'unsupported' };

/** The channel was refused: by this controller's list or by the host. */
function isRefused(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error))
    return false;
  return (
    error.code === CHANNEL_UNAVAILABLE_CODE ||
    error.code === REMOTE_IPC_UNAUTHORIZED_CODE
  );
}

export function createChannelWorkflowRunClient(
  channels: ChannelClient,
  /** Whether the computer's open session announced the read, at call time. */
  supported: () => boolean,
): ChatWorkflowRunClient {
  return {
    supports: (): boolean => supported(),
    async read(scope, runId): Promise<ChatWorkflowRunRead> {
      if (!supported()) return UNSUPPORTED;
      let reply: unknown;
      try {
        reply = await channels.invoke(
          REMOTE_IPC_CHANNELS.activityReadChatWorkflowRun,
          anyReply<unknown>(),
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
