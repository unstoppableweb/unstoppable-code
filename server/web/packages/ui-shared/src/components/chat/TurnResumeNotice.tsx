'use client';

import type { JSX } from 'react';
import {
  Notice,
  NoticeButton,
  type NoticeIntent,
} from '../../primitives/Notice';

export interface TurnResumeNoticeProps {
  title: string;
  message: string;
  intent?: Extract<NoticeIntent, 'neutral' | 'attention'>;
  resumeLabel: string;
  onResume: () => void;
  busy?: boolean;
  busyLabel?: string;
  error?: string;
  onDismiss?: () => void;
  dismissLabel?: string;
  'data-testid'?: string;
}

export function TurnResumeNotice({
  title,
  message,
  intent = 'neutral',
  resumeLabel,
  onResume,
  busy = false,
  busyLabel,
  error,
  onDismiss,
  dismissLabel = 'Dismiss',
  'data-testid': testId = 'turn-resume',
}: TurnResumeNoticeProps): JSX.Element {
  return (
    <Notice
      errorSource="turn-resume-title"
      intent={error ? 'attention' : intent}
      title={title}
      aria-busy={busy || undefined}
      data-testid={testId}
      {...(error ? { detail: error } : {})}
      {...(onDismiss !== undefined
        ? {
            onDismiss,
            dismissDisabled: busy,
            dismissLabel,
            dismissTestId: `${testId}-dismiss`,
          }
        : {})}
      actions={
        <NoticeButton
          variant="primary"
          busy={busy}
          {...(busyLabel !== undefined ? { busyLabel } : {})}
          onClick={onResume}
          data-testid={`${testId}-button`}
        >
          {resumeLabel}
        </NoticeButton>
      }
    >
      {message}
    </Notice>
  );
}
