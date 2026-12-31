import { useCallback, useEffect, useRef, useState } from 'react';
import {
  useChatTabRenderState,
  type ChatRenderTarget,
  type ChatTab,
} from '@/stores/chatStore';
import {
  composerTurnActivity,
  type ComposerTurnActivity,
} from '@/stores/chat/turn-activity';
import {
  confirmCanonicalTurn,
  type CanonicalTurnConfirmation,
} from '@/stores/chat/turn-confirmation';

export interface ComposerTurnActivityState {
  activity: ComposerTurnActivity;
  confirmTurn: () => Promise<CanonicalTurnConfirmation>;
  confirmStuckTurn: () => Promise<boolean>;
}

const UNKNOWN_TURN: CanonicalTurnConfirmation = { state: 'unknown' };

export function useComposerTurnActivity(
  target: ChatRenderTarget | null,
  status: ChatTab['status'] | undefined,
): ComposerTurnActivityState {
  const sendingLease = useChatTabRenderState(
    target,
    (entry) => entry.tab?.sendingLease,
  );
  const runtimeStatus = useChatTabRenderState(
    target,
    (entry) => entry.runtime?.status,
  );
  const activeTurnId = useChatTabRenderState(
    target,
    (entry) => entry.runtime?.activeTurn?.userMessageId,
  );

  const [now, setNow] = useState(() => Date.now());
  const leaseDeadline =
    sendingLease?.state === 'pending' ? sendingLease.deadline : undefined;
  useEffect(() => {
    if (leaseDeadline === undefined) return;
    const timer = window.setTimeout(
      () => setNow(Date.now()),
      Math.max(0, leaseDeadline - Date.now()),
    );
    return (): void => window.clearTimeout(timer);
  }, [leaseDeadline]);

  const activity = composerTurnActivity(
    { status: status ?? 'idle', sendingLease },
    runtimeStatus === undefined ? undefined : { status: runtimeStatus },
    now,
  );

  const activeTurnIdRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    activeTurnIdRef.current = activeTurnId;
  }, [activeTurnId]);

  const projectId = target?.projectId;
  const worktreeId = target?.worktreeId;
  const chatId = target?.chatId;
  const confirmTurn = useCallback(
    (): Promise<CanonicalTurnConfirmation> =>
      projectId && worktreeId && chatId
        ? confirmCanonicalTurn({ projectId, worktreeId, chatId })
        : Promise.resolve(UNKNOWN_TURN),
    [chatId, projectId, worktreeId],
  );
  const confirmStuckTurn = useCallback(async (): Promise<boolean> => {
    const shownTurnId = activeTurnIdRef.current;
    try {
      const confirmation = await confirmTurn();
      return (
        confirmation.state === 'active' &&
        (shownTurnId === undefined ||
          confirmation.userMessageId === undefined ||
          confirmation.userMessageId === shownTurnId)
      );
    } catch {
      return false;
    }
  }, [confirmTurn]);

  return { activity, confirmTurn, confirmStuckTurn };
}
