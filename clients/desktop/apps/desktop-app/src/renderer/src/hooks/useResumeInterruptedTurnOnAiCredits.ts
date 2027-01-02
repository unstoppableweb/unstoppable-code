import { newComposerMessageId } from '@/stores/chat/ids';
import { messagesForRecall } from '@/stores/chat/local-refusal';
import { FAILED_TURN_RETRY_PREFIX } from '@canopy/protocol/remote-control';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { computeUsageLimitResumePrompt } from '@canopy/execution-engine/lib/usage-limit-resume-prompt';
import { findPendingUsageLimitResume } from '@/lib/scheduledUsageLimitResume';
import {
  chatBannerKey,
  useAiCreditsBannerStore,
  type ChatBannerTarget,
  type UsageLimitBannerInfo,
} from '@/stores/aiCreditsBannerStore';
import { useAutomationsStore } from '@/stores/automationsStore';
import { clearResumedChatUsageLimitBanner } from '@/stores/chat/tab-utils';
import { useChatStore } from '@/stores/chatStore';

const CONTINUE_FAILED_COPY = 'Could not continue this chat. Try again.';

const sending = new Set<string>();
const listeners = new Set<() => void>();

function setSending(key: string, value: boolean): void {
  if (value) sending.add(key);
  else sending.delete(key);
  listeners.forEach((listener) => listener());
}

function subscribeSending(listener: () => void): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

async function retireScheduledResume(target: ChatBannerTarget): Promise<void> {
  const automations = useAutomationsStore.getState();
  const pending = findPendingUsageLimitResume(
    automations.activities,
    {
      workspaceId: target.projectId,
      worktreeId: target.worktreeId,
      chatId: target.chatId,
    },
    Date.now(),
  );
  if (!pending) return;
  try {
    const deleted = await automations.deleteActivity(pending.id);
    if (deleted.ok) return;
    await automations.updateActivity({ id: pending.id, enabled: false });
  } catch {}
}

function interruptedTurnRecord(key: string): UsageLimitBannerInfo | undefined {
  const record = useAiCreditsBannerStore.getState().usageLimitByChat[key];
  return record?.restoredBySwitch ? undefined : record;
}

interface ResumeInterruptedTurnOnAiCredits {
  resume: (owner?: number) => Promise<void>;
  busy: boolean;
  error: string | null;
  pending: boolean;
}

export function useResumeInterruptedTurnOnAiCredits(
  target: ChatBannerTarget | null,
): ResumeInterruptedTurnOnAiCredits {
  const key = target ? chatBannerKey(target) : null;
  const pending = useAiCreditsBannerStore((state) => {
    const record = key !== null ? state.usageLimitByChat[key] : undefined;
    return record !== undefined && record.restoredBySwitch !== true;
  });
  const busy = useSyncExternalStore(
    subscribeSending,
    () => (key !== null ? sending.has(key) : false),
    () => false,
  );
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    setError(null);
  }, [key, pending]);

  const resume = useCallback(
    async (localAccountEpoch?: number): Promise<void> => {
      if (!target || key === null || sending.has(key)) return;
      const tab = useChatStore
        .getState()
        .worktreeChats[`${target.projectId}/${target.worktreeId}`]?.tabs.find(
          (candidate) => candidate.id === target.chatId,
        );
      if (
        !tab ||
        tab.readOnly ||
        tab.status === 'streaming' ||
        tab.queuedMessages.length > 0
      )
        return;
      const recordBefore = interruptedTurnRecord(key);
      if (recordBefore === undefined) return;
      setSending(key, true);
      if (mounted.current) setError(null);
      let rejected = false;
      const markRejected = (): void => {
        rejected = true;
      };
      let departed = false;
      let uncertain = false;
      let accepted = false;
      try {
        const prompt = computeUsageLimitResumePrompt(
          messagesForRecall(tab.messages, tab.pendingUserMessages),
        );
        await useChatStore
          .getState()
          .sendMessage(
            prompt.text,
            prompt.fileReferences,
            target,
            prompt.inputMode ?? 'typed',
            {
              localAccountEpoch,
              userMessageId: newComposerMessageId(
                `${FAILED_TURN_RETRY_PREFIX}-${crypto.randomUUID()}`,
              ),
              ...(prompt.attachmentPaths?.length
                ? { attachmentPaths: prompt.attachmentPaths }
                : {}),
              ...(prompt.attachmentPromptContexts?.length
                ? { attachmentPromptContexts: prompt.attachmentPromptContexts }
                : {}),
              throwOnDispatchFailure: true,
              onOwnerChanged: () => {
                departed = true;
              },
              onDispatchUncertain: () => {
                uncertain = true;
              },
              onDispatchRejected: markRejected,
              onPreDispatchRejected: markRejected,
            },
          );
        accepted = !rejected;
      } catch {
        accepted = uncertain;
      }
      try {
        if (departed) return;
        if (!accepted) {
          if (mounted.current) setError(CONTINUE_FAILED_COPY);
          return;
        }
        clearResumedChatUsageLimitBanner(target, recordBefore);
      } finally {
        setSending(key, false);
      }
      await retireScheduledResume(target);
    },
    [key, target],
  );

  return { resume, busy, error, pending };
}
