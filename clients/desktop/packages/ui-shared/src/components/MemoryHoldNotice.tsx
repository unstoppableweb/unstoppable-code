'use client';

import type { JSX } from 'react';
import { Notice, NoticeButton } from '../primitives/Notice';

export interface MemoryHoldNoticeProps {
  readonly count: number;
  readonly onStartNow?: () => void;
  readonly onOpenSettings?: () => void;
}

export function MemoryHoldNotice({
  count,
  onStartNow,
  onOpenSettings,
}: MemoryHoldNoticeProps): JSX.Element {
  const title =
    count === 1
      ? '1 message waiting for memory'
      : `${String(count)} messages waiting for memory`;
  const actions =
    onStartNow || onOpenSettings ? (
      <>
        {onOpenSettings ? (
          <NoticeButton
            variant="secondary"
            onClick={onOpenSettings}
            data-testid="memory-hold-settings-link"
          >
            Open performance settings
          </NoticeButton>
        ) : null}
        {onStartNow ? (
          <NoticeButton
            variant="primary"
            onClick={onStartNow}
            data-testid="memory-hold-start-now"
          >
            Start now
          </NoticeButton>
        ) : null}
      </>
    ) : undefined;
  return (
    <Notice
      intent="attention"
      title={title}
      data-testid="memory-hold-notice"
      {...(actions ? { actions } : {})}
    >
      {count === 1
        ? 'Memory is high, so new turns wait while running ones finish. Your message starts on its own.'
        : 'Memory is high, so new turns wait while running ones finish. They start in order on their own.'}
    </Notice>
  );
}
