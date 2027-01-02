import { useCallback, useEffect, useState } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type {
  AgentProviderType,
  UsageLimitedChatTarget,
} from '@canopy/desktop-shared/types';
import type { QueuedMessageQueueStall } from '@canopy/protocol/remote-control/shell';

const REFRESH_INTERVAL_MS = 30_000;

export const SIGN_IN_HOLD_STALL: QueuedMessageQueueStall = {
  reason: 'login_required',
  canStartNow: true,
};
export const SIGN_IN_HOLD_MESSAGE = 'A login paused this chat.';

async function signInHoldsChat(
  provider: AgentProviderType,
  target: UsageLimitedChatTarget,
): Promise<boolean> {
  const groups = await window.api.listUsageLimitedIdleChats({
    provider,
    target,
  });
  return groups.some(({ chats }) =>
    chats.some(({ resumeReason }) => resumeReason === 'provider_sign_in'),
  );
}

export function useSignInQueueHold(
  target: UsageLimitedChatTarget | null,
  provider: AgentProviderType | undefined,
  messagesWait: boolean,
): (() => Promise<void>) | null {
  const [held, setHeld] = useState(false);
  const projectId = target?.projectId;
  const worktreeId = target?.worktreeId;
  const chatId = target?.chatId;
  useEffect(() => {
    if (
      !messagesWait ||
      provider === undefined ||
      projectId === undefined ||
      worktreeId === undefined ||
      chatId === undefined
    )
      return;
    let cancelled = false;
    const read = (): void => {
      void signInHoldsChat(provider, { projectId, worktreeId, chatId }).then(
        (holds) => {
          if (!cancelled) setHeld(holds);
        },
        () => undefined,
      );
    };
    read();
    const interval = window.setInterval(read, REFRESH_INTERVAL_MS);
    return (): void => {
      cancelled = true;
      window.clearInterval(interval);
      setHeld(false);
    };
  }, [chatId, messagesWait, projectId, provider, worktreeId]);
  const startNow = useCallback(async (): Promise<void> => {
    if (
      projectId === undefined ||
      worktreeId === undefined ||
      chatId === undefined
    )
      return;
    try {
      await window.api.chat.cancel({ projectId, worktreeId, chatId });
    } catch (error) {
      reportClientAppError(error);
    }
  }, [chatId, projectId, worktreeId]);
  return held && messagesWait ? startNow : null;
}
