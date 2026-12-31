import { useEffect, useRef, useState, type JSX } from 'react';
import { Notice, NoticeButton } from '@canopy/ui-shared/components';
import {
  discardReturnedSend,
  returnedSendText,
  useWaitingChatDrafts,
} from '@/lib/chatDraftInbox';
import { copyTextToClipboard } from '@/lib/clipboard';
import {
  RETURNED_TOO_LONG_COPIED,
  RETURNED_TOO_LONG_COPY,
  RETURNED_TOO_LONG_COPY_FAILED,
  RETURNED_TOO_LONG_DISCARD,
  RETURNED_TOO_LONG_TITLE,
  returnedTooLongMessage,
} from './chatDraftNoticeCopy';

const COPIED_MS = 2_000;

export function ReturnedMessageNotice({
  chatId,
}: {
  readonly chatId: string | undefined;
}): JSX.Element | null {
  const returned = useWaitingChatDrafts((state) =>
    state.tooLong.find(({ request }) => request.chatId === chatId),
  );
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [failedId, setFailedId] = useState<string | null>(null);
  const reset = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => (): void => clearTimeout(reset.current), []);
  if (!returned) return null;
  const { request, reason } = returned;
  const copy = async (): Promise<void> => {
    const copied = await copyTextToClipboard(returnedSendText(request));
    setFailedId(copied ? null : request.userMessageId);
    if (!copied) return;
    setCopiedId(request.userMessageId);
    clearTimeout(reset.current);
    reset.current = setTimeout(() => setCopiedId(null), COPIED_MS);
  };
  return (
    <Notice
      intent="attention"
      composerRank="returned-message-too-long"
      data-testid="chat-input-returned-too-long"
      title={RETURNED_TOO_LONG_TITLE}
      actions={
        <>
          <NoticeButton onClick={(): void => discardReturnedSend(request)}>
            {RETURNED_TOO_LONG_DISCARD}
          </NoticeButton>
          <NoticeButton variant="primary" onClick={(): void => void copy()}>
            {copiedId === request.userMessageId
              ? RETURNED_TOO_LONG_COPIED
              : RETURNED_TOO_LONG_COPY}
          </NoticeButton>
        </>
      }
    >
      {failedId === request.userMessageId
        ? RETURNED_TOO_LONG_COPY_FAILED
        : returnedTooLongMessage(reason)}
    </Notice>
  );
}
