import type { JSX } from 'react';
import { Notice, NoticeButton } from '@canopy/ui-shared/components';
import { useLateSends } from '@/lib/chatSendsWaiting';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import {
  EARLIER_SEND_WAITING,
  EARLIER_SEND_WAITING_SCHEDULE,
  EARLIER_SEND_WAITING_SEND,
} from './chatDraftNoticeCopy';

export function EarlierSendNotice({
  chatId,
}: {
  readonly chatId: string | undefined;
}): JSX.Element | null {
  const accountEpoch = useWorkspaceContextStore((state) => state.accountEpoch);
  const late = useLateSends((state) =>
    state.sends.find(
      (send) => send.chatId === chatId && send.accountEpoch === accountEpoch,
    ),
  );
  if (!late) return null;
  return (
    <Notice
      intent="attention"
      composerRank="earlier-send-waiting"
      data-testid="chat-input-earlier-send-waiting"
      actions={
        <NoticeButton variant="primary" onClick={late.sendNow}>
          {late.scheduled
            ? EARLIER_SEND_WAITING_SCHEDULE
            : EARLIER_SEND_WAITING_SEND}
        </NoticeButton>
      }
    >
      {EARLIER_SEND_WAITING}
    </Notice>
  );
}
