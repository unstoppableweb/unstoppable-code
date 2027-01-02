import type { JSX } from 'react';
import { Notice, NoticeButton } from '../primitives/Notice';

export interface AccountProxyFailureNoticeProps {
  message: string;
  onOpenSettings?: () => void;
  dataTestId?: string;
}

export function AccountProxyFailureNotice({
  message,
  onOpenSettings,
  dataTestId = 'chat-account-proxy-failure-notice',
}: AccountProxyFailureNoticeProps): JSX.Element {
  return (
    <Notice
      errorSource="account-proxy-failure"
      intent="destructive"
      role="none"
      data-chat-notice=""
      title="The multi-account proxy can't run this chat."
      data-testid={dataTestId}
      actions={
        onOpenSettings ? (
          <NoticeButton
            variant="primary"
            data-testid={`${dataTestId}-open-settings`}
            onClick={onOpenSettings}
          >
            Open proxy settings
          </NoticeButton>
        ) : undefined
      }
    >
      {message}
    </Notice>
  );
}
