import type { JSX } from 'react';
import type { CodexAccountModelAccessFailure } from '@canopy/protocol/auth-recovery';
import { Notice, NoticeButton } from '../primitives/Notice';

export interface CodexAccountModelNoticeProps {
  failure: CodexAccountModelAccessFailure;
  onUseFallback?: () => void;
  busy?: boolean;
  disabled?: boolean;
  dataTestId?: string;
}

export function CodexAccountModelNotice({
  failure,
  onUseFallback,
  busy = false,
  disabled = false,
  dataTestId = 'chat-codex-account-model-notice',
}: CodexAccountModelNoticeProps): JSX.Element {
  const fallbackLabel =
    failure.fallbackModel !== undefined
      ? failure.fallbackModelLabel
      : undefined;
  const actionable = onUseFallback !== undefined && fallbackLabel !== undefined;
  return (
    <Notice
      errorSource="codex-account-model"
      intent="destructive"
      role="none"
      title={`Your ChatGPT account can't use ${failure.modelLabel}.`}
      data-testid={dataTestId}
      actions={
        actionable ? (
          <NoticeButton
            variant="primary"
            data-testid={`${dataTestId}-use-fallback`}
            busy={busy}
            disabled={disabled}
            onClick={onUseFallback}
          >
            {`Use ${fallbackLabel}`}
          </NoticeButton>
        ) : undefined
      }
    >
      {fallbackLabel === undefined ? 'Choose another model.' : null}
    </Notice>
  );
}
