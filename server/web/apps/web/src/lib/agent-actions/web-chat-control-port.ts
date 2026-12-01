import {
  AgentPortError,
  type AgentChatControlPort,
} from '@canopy/agent-actions';
import type { WebAgentActionHost } from './host-context';
import type { WebAgentBackend } from './web-environment-port';

/**
 * `chat.interrupt`, `chat.cancel` and `chat.archive` for a cloud chat's
 * agent, as the chat's owner (CAN-6306). The family has already found the
 * target in the calling chat's project and refused the calling chat. A
 * stop is recorded as the agent's; an archive is the owner's own archive,
 * which the user can restore.
 */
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
      // A task's root archives the task, tabs included, so archiving the
      // root of the calling chat's own task would archive the caller.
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
