import { FAILED_TURN_RETRY_PREFIX } from '@canopy/protocol/remote-control';
import { useCallback, useState } from 'react';
import { computeUsageLimitResumePrompt } from '@canopy/execution-engine/lib/usage-limit-resume-prompt';
import { useChatHere } from '@/components/chat/resolve-chat-target';
import { useChatStore, useChatTabRenderState } from '@/stores/chatStore';
import type { ChatTab } from '@/stores/chat/types';
import { newComposerMessageId } from '@/stores/chat/ids';
import { resendSentDraft, sentDraftOutcome } from '@/stores/chat/local-refusal';

const dispatching = new Set<string>();
const failedResumeMessageIds = new Set<string>();

function hasMovedPastFailure(
  tab: ChatTab | undefined,
  messageId: string | undefined,
): boolean {
  if (!tab || !messageId) return false;
  const index = tab.messages.findIndex((message) => message.id === messageId);
  if (index < 0) return false;
  return tab.messages
    .slice(index + 1)
    .some(
      (message) =>
        message.role === 'user' &&
        !failedResumeMessageIds.has(message.id) &&
        message.blocks.some((block) => block.type === 'text'),
    );
}

function findTab(key: string, chatId: string): ChatTab | undefined {
  return useChatStore
    .getState()
    .worktreeChats[key]?.tabs.find((candidate) => candidate.id === chatId);
}

interface AuthRecoveryResume {
  retired: boolean;
  canResume: boolean;
  resuming: boolean;
  error: string | null;
  resume: () => Promise<void>;
}

export function useAuthRecoveryResume(
  chatId: string | undefined,
  messageId: string | undefined,
): AuthRecoveryResume {
  const { target } = useChatHere(chatId);
  const key = target ? `${target.projectId}/${target.worktreeId}` : '';
  const tab = useChatTabRenderState(target, (entry) => entry.tab);
  const [resuming, setResuming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const retired = hasMovedPastFailure(tab, messageId);
  const canResume = Boolean(
    target &&
    messageId &&
    tab &&
    !retired &&
    tab.messages.some((message) => message.id === messageId) &&
    tab.status !== 'streaming' &&
    !tab.readOnly &&
    !tab.queuedMessages.length,
  );

  const resume = useCallback(async (): Promise<void> => {
    if (!target || !messageId || dispatching.has(key + '/' + target.chatId))
      return;
    const current = findTab(key, target.chatId);
    if (
      !current ||
      current.readOnly ||
      current.status === 'streaming' ||
      current.queuedMessages.length ||
      !current.messages.some((message) => message.id === messageId) ||
      hasMovedPastFailure(current, messageId)
    )
      return;
    const lock = key + '/' + target.chatId;
    dispatching.add(lock);
    setResuming(true);
    setError(null);
    let uncertain = false;
    const previousMessageIds = new Set(
      current.messages.map((message) => message.id),
    );
    try {
      const prompt = computeUsageLimitResumePrompt(current.messages);
      const userMessageId = newComposerMessageId(
        `${FAILED_TURN_RETRY_PREFIX}-${crypto.randomUUID()}`,
      );
      const refused = prompt.resendsUserMessage
        ? [...current.messages]
            .reverse()
            .find((message) => message.role === 'user')
        : undefined;
      if (refused) resendSentDraft(refused.id, userMessageId);
      const sentDraft = sentDraftOutcome(userMessageId);
      await useChatStore
        .getState()
        .sendMessage(
          prompt.text,
          prompt.fileReferences,
          target,
          prompt.inputMode ?? 'typed',
          {
            userMessageId,
            attachmentPaths: prompt.attachmentPaths,
            attachmentPromptContexts: prompt.attachmentPromptContexts,
            throwOnDispatchFailure: true,
            onDispatchAccepted: sentDraft.accepted,
            onQueuedWithoutDispatch: sentDraft.queued,
            onDispatchUncertain: () => {
              uncertain = true;
            },
          },
        );
    } catch {
      if (uncertain) return;
      for (const message of findTab(key, target.chatId)?.messages ?? []) {
        if (message.role === 'user' && !previousMessageIds.has(message.id))
          failedResumeMessageIds.add(message.id);
      }
      setError('Could not resume. Try again.');
    } finally {
      dispatching.delete(lock);
      setResuming(false);
    }
  }, [key, messageId, target]);
  return {
    retired,
    canResume,
    resuming,
    error,
    resume,
  };
}
