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

export function chatRetryAccountRouting(
  routed: boolean | undefined,
): ChatRetryAccountRouting {
  if (routed === undefined) return 'unknown';
  return routed ? 'ai_credits' : 'native';
}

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

export const electronChatRetryHostFacts: ChatRetryHostFactsPort = {
  isRetryEligible: (target) => isTransientRetryEligibleTarget(target),
  accountRouting: ({ projectId, worktreeId, chatId }) =>
    chatRetryAccountRouting(
      getSessionAiCreditsRoutedState(projectId, worktreeId, chatId),
    ),
  isBusy: (target) => isChatRetryBusy(getAllActiveSessionInfos(), target),
};
