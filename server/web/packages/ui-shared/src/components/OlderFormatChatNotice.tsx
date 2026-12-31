import type { JSX } from 'react';
import { OLDER_FORMAT_CHAT_NOTICE_COPY } from '../lib/older-format-chat-copy';
import { Notice, NoticeButton } from '../primitives/Notice';

export { OLDER_FORMAT_CHAT_NOTICE_COPY };

export function OlderFormatChatNotice({
  onCreateChat,
  disabled = false,
}: {
  onCreateChat: () => void;
  disabled?: boolean;
}): JSX.Element {
  return (
    <Notice
      title={OLDER_FORMAT_CHAT_NOTICE_COPY.title}
      data-testid="older-format-chat-notice"
      actions={
        <NoticeButton
          variant="primary"
          onClick={onCreateChat}
          disabled={disabled}
        >
          {OLDER_FORMAT_CHAT_NOTICE_COPY.action}
        </NoticeButton>
      }
    >
      {OLDER_FORMAT_CHAT_NOTICE_COPY.message}
    </Notice>
  );
}
