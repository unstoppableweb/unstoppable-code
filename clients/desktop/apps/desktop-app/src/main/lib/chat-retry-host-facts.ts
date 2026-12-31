import type {
  ChatRetryAccountRouting,
  ChatRetryHostFactsPort,
  ChatRetryTarget,
} from '@canopy/core-runtime/node/chat/transient-retry/ports';
import type { ChatActiveSessionInfo } from '@canopy/desktop-shared/types';
import {
  getAllActiveSessionInfos,
  getSessionAiCreditsRoutedState,
} from '@canopy/core-runtime/node/agent/session';
import { isTransientRetryEligibleTarget } from '@canopy/desktop-shared/node/lib/chat-targets';

/**
 * A live session's routing answer as the chat retry scheduler reads it
 * (CAN-7735). No registered session is `unknown`, never `native`: an idle AI
 * Credits chat has no session after a restart.
 */
export function chatRetryAccountRouting(
  routed: boolean | undefined,
): ChatRetryAccountRouting {
  if (routed === undefined) return 'unknown';
  return routed ? 'ai_credits' : 'native';
}

/** A turn is running or messages are queued for the chat in `sessions`. */
export function isChatRetryBusy(
  sessions: readonly ChatActiveSessionInfo[],
  { projectId, worktreeId, chatId }: ChatRetryTarget,
): boolean {
  return sessions.some(
    (session) =>
      session.projectId === projectId &&
      session.worktreeId === worktreeId &&
      session.chatId === chatId &&
      (session.turnActive || session.pendingMessageCount > 0),
  );
}

/** Electron main's live-session facts; S2 serves the same port from the worker. */
export const electronChatRetryHostFacts: ChatRetryHostFactsPort = {
  isRetryEligible: (target) => isTransientRetryEligibleTarget(target),
  accountRouting: ({ projectId, worktreeId, chatId }) =>
    chatRetryAccountRouting(
      getSessionAiCreditsRoutedState(projectId, worktreeId, chatId),
    ),
  isBusy: (target) => isChatRetryBusy(getAllActiveSessionInfos(), target),
};
