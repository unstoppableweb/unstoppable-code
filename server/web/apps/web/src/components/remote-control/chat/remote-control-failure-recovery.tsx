'use client';

import {
  useEffect,
  useMemo,
  useState,
  type JSX,
  type ReactNode,
  type ComponentProps,
} from 'react';
import type {
  RemoteControlChatMessage,
  RemoteControlChatTurnEnd,
} from '@canopy/protocol/remote-control/shell';
import { useCanopyClient } from '@canopy/app-state';
import {
  CanopyProxyRetryRecoveryProvider,
  type CanopyProxyRetryRecovery,
} from '@canopy/ui-shared/components';
import { RemoteControlSharedChatPanel } from '../remote-control-shared-chat-panel';

/**
 * Browser port for a failed turn's Retry (CAN-7435): the computer's
 * `chat.checkFailedTurnRetry` / `chat.retryFailedTurn` client operations,
 * gated by `chatFailureRetry`. The shared notice owns all presentation; the
 * adapter owns idempotency (one `userMessageId` per failure notice) and the
 * host cancels a pending automatic retry when this send is accepted.
 */
export function RemoteControlFailureRecovery({
  target,
  messages,
  supported,
  disabled,
  turnEnd,
  turnActive,
  children,
}: {
  target: { projectId: string; worktreeId: string; chatId: string };
  messages: readonly RemoteControlChatMessage[];
  supported: boolean;
  disabled: boolean;
  turnEnd?: RemoteControlChatTurnEnd;
  turnActive?: boolean;
  children: ReactNode;
}): JSX.Element {
  const client = useCanopyClient();
  const { projectId, worktreeId, chatId } = target;
  // The computer's automatic-retry state for this chat, as desktop's notice
  // reads it. Dropped on a chat switch and whenever `supported` turns off,
  // which the shell does while the computer's link is down: a missed "retry
  // finished" event must not hide Retry for good, and the host cancels a
  // pending automatic retry once a person's send is accepted.
  const [automaticRetry, setAutomaticRetry] = useState<{
    readonly chatId: string;
    readonly blocking: boolean;
  } | null>(null);
  useEffect(() => {
    if (!supported) return undefined;
    const stopRetry = client.subscribe(
      'chat.transientRetry',
      (event) => {
        if (
          event.projectId !== projectId ||
          event.worktreeId !== worktreeId ||
          event.chatId !== chatId
        )
          return;
        setAutomaticRetry({
          chatId: event.chatId,
          blocking: event.active && !event.exhausted,
        });
      },
      {
        workspaceLocalId: projectId,
        worktreeLocalId: worktreeId,
        chatLocalId: chatId,
      },
    );
    return (): void => {
      stopRetry();
      setAutomaticRetry(null);
    };
  }, [client, supported, projectId, worktreeId, chatId]);
  const automaticRetryActive =
    automaticRetry?.chatId === chatId && automaticRetry.blocking;

  const recovery = useMemo<CanopyProxyRetryRecovery>(() => {
    const identity = (
      messageId: string,
    ): { turnUserMessageId: string; noticeText: string } | null => {
      const index = messages.findIndex(
        (message) => message.messageId === messageId,
      );
      const notice = messages[index];
      if (index < 0 || !notice) return null;
      for (let i = index - 1; i >= 0; i--) {
        const message = messages[i];
        if (message?.role === 'user' && !message.continuesTurn)
          return {
            turnUserMessageId: message.messageId,
            noticeText: notice.text,
          };
      }
      return null;
    };
    const failedTurn = (
      messageId: string,
    ): { turnUserMessageId: string; noticeText: string } | null => {
      const failure = identity(messageId);
      if (
        !supported ||
        disabled ||
        turnActive ||
        automaticRetryActive ||
        !failure ||
        turnEnd?.userMessageId !== failure.turnUserMessageId ||
        turnEnd.outcome !== 'failed'
      )
        return null;
      return failure;
    };
    return {
      checkAvailability: async (messageId): Promise<boolean> => {
        const failure = failedTurn(messageId);
        if (!failure) return false;
        const result = await client.query('chat.checkFailedTurnRetry', {
          projectId,
          worktreeId,
          chatId,
          ...failure,
        });
        return result.available;
      },
      retry: async (messageId): Promise<void> => {
        const failure = failedTurn(messageId);
        if (!failure) throw new Error('Retry is no longer available.');
        // Rejects unless the computer accepted the re-send; a repeated click
        // reuses the same message id and gets `already_applied`.
        await client.command('chat.retryFailedTurn', {
          projectId,
          worktreeId,
          chatId,
          ...failure,
        });
      },
    };
  }, [
    client,
    projectId,
    worktreeId,
    chatId,
    messages,
    supported,
    disabled,
    turnEnd,
    turnActive,
    automaticRetryActive,
  ]);
  return (
    <CanopyProxyRetryRecoveryProvider value={recovery}>
      {children}
    </CanopyProxyRetryRecoveryProvider>
  );
}

/** Keep the recovery port at the host mount, outside the shared chat UI. */
export function RemoteControlFailureRecoveryPanel({
  recovery,
  ...props
}: ComponentProps<typeof RemoteControlSharedChatPanel> & {
  recovery: Omit<
    ComponentProps<typeof RemoteControlFailureRecovery>,
    'children'
  >;
}): JSX.Element {
  return (
    <RemoteControlFailureRecovery {...recovery}>
      <RemoteControlSharedChatPanel {...props} />
    </RemoteControlFailureRecovery>
  );
}
