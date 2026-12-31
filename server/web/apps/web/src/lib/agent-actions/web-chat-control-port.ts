import {
  AgentPortError,
  type AgentChatControlPort,
} from '@canopy/agent-actions';
import type { WebAgentActionHost } from './host-context';
import type { WebAgentBackend } from './web-environment-port';

export function createWebChatControlPort(
  backend: WebAgentBackend,
): AgentChatControlPort<WebAgentActionHost> {
  return {
    interrupt: async (target, call) => {
      const stopped = await backend.stopTurns(call.host, {
        chatId: target.chatId,
        cancelQueued: false,
        idempotencyKey: target.idempotencyKey,
      });
      return { chatId: target.chatId, interrupted: stopped.interrupted };
    },
    cancel: async (target, call) => ({
      chatId: target.chatId,
      ...(await backend.stopTurns(call.host, {
        chatId: target.chatId,
        cancelQueued: true,
        idempotencyKey: target.idempotencyKey,
      })),
    }),
    archive: async (target, call) => {
      if (target.chatId === call.host.scope.worktreeId)
        throw new AgentPortError(
          'invalid_target',
          `Chat ${target.chatId} is the first chat of this chat's task. Archiving it would archive this chat too.`,
        );
      return {
        chatId: target.chatId,
        ...(await backend.archiveChat(call.host, target.chatId)),
      };
    },
  };
}
