import { runAgentHostWrite } from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { CORE_CHAT_INGEST_GRANT } from '@canopy/protocol/canopy-core';
import {
  DAEMON_CHAT_INGEST_PLATFORMS,
  type ChatTurnPauseRouteOptions,
} from './daemon-chat-ingest-route';
import { runningMainHostedTurn } from './daemon-chat-provider-event-route';
import {
  openDaemonChatSession,
  resolveDaemonChatRoute,
  typedChatDaemonError,
} from './daemon-chat-session';

const OPERATION = 'core.chat.remoteAnswer.record';

export async function recordRemoteChatAnswer(
  target: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  },
  requestId: string,
  inProcess: () => Promise<void>,
  options: ChatTurnPauseRouteOptions = {},
): Promise<void> {
  if (
    resolveDaemonChatRoute(DAEMON_CHAT_INGEST_PLATFORMS, options)() !== 'daemon'
  )
    return inProcess();
  const { projectId, worktreeId, chatId } = target;
  runningMainHostedTurn(target)?.noteRemoteAnswer();
  try {
    await runAgentHostWrite({
      operation: OPERATION,
      daemon: async (attempt) => {
        const client = await (
          options.session ??
          ((): ReturnType<typeof openDaemonChatSession> =>
            openDaemonChatSession('electron-main:chat-ingest', [
              CORE_CHAT_INGEST_GRANT,
            ]))
        )();
        attempt.markReached();
        attempt.markDispatched();
        try {
          return await client.instruction(OPERATION, {
            scope: { projectId, worktreeId },
            chatId,
            requestId,
            _meta: { idempotencyKey: `remote-answer:${chatId}:${requestId}` },
          });
        } catch (error) {
          if (client.signal?.aborted) throw new CanopyOutcomeUnknownError();
          throw error;
        }
      },
    });
  } catch (error) {
    if (error instanceof CanopyOutcomeUnknownError) throw error;
    throw typedChatDaemonError(error);
  }
}
