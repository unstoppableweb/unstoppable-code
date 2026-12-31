import type { JSX } from 'react';
import { Notice, NoticeButton } from '../primitives/Notice';

export interface ClaudeAiCreditsFallbackErrorNoticeProps {
  onSignIn?: () => void;
}

export function ClaudeAiCreditsFallbackErrorNotice({
  onSignIn,
}: ClaudeAiCreditsFallbackErrorNoticeProps): JSX.Element {
  return (
    <Notice
      errorSource="claude-ai-credits-fallback-error"
      displayErrorCode="external.sign_in_required"
      intent="destructive"
      role="none"
      title="Claude is signed out."
      data-testid="claude-ai-credits-fallback-error"
      actions={
        onSignIn ? (
          <NoticeButton
            variant="primary"
            data-testid="claude-fallback-sign-in"
            onClick={onSignIn}
          >
            Reconnect Claude
          </NoticeButton>
        ) : undefined
      }
    >
      {onSignIn
        ? "Credits couldn't run this chat in its place. Reconnect Claude, then send your message again."
        : "Credits couldn't run this chat in its place. Reconnect Claude on your computer, then send your message again."}
    </Notice>
  );
}
