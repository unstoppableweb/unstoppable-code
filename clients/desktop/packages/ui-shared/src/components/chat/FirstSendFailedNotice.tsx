'use client';

import { useEffect, useRef, useState, type JSX } from 'react';
import { Notice, NoticeButton } from '../../primitives/Notice';

export const FIRST_SEND_FAILED_CHOOSE_MODEL_LABEL = 'Choose another model';
export const FIRST_SEND_FAILED_RETRY_LABEL = 'Try again';
export const FIRST_SEND_FAILED_RETRYING_LABEL = 'Trying again…';

export interface FirstSendFailedNoticeProps {
  title: string;
  message: string;
  onChooseModel: () => void;
  onRetry?: () => void;
  busy?: boolean;
  focusKey?: string | null;
  onDismiss?: () => void;
  className?: string;
  'data-testid'?: string;
}

export function FirstSendFailedNotice({
  title,
  message,
  onChooseModel,
  onRetry,
  busy = false,
  focusKey,
  onDismiss,
  className,
  'data-testid': testId = 'first-send-failed-notice',
}: FirstSendFailedNoticeProps): JSX.Element {
  const [chooseModelButton, setChooseModelButton] =
    useState<HTMLButtonElement | null>(null);
  const focusedKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (focusKey === null || focusKey === undefined) return;
    if (focusKey === focusedKeyRef.current) return;
    if (busy) return;
    if (chooseModelButton === null) return;
    focusedKeyRef.current = focusKey;
    chooseModelButton.focus();
  }, [focusKey, busy, chooseModelButton]);

  return (
    <Notice
      errorSource="first-send-failed-title"
      intent="destructive"
      title={title}
      aria-busy={busy || undefined}
      className={className}
      data-testid={testId}
      onDismiss={onDismiss}
      actions={
        <>
          {onRetry !== undefined && (
            <NoticeButton
              variant="secondary"
              busy={busy}
              busyLabel={FIRST_SEND_FAILED_RETRYING_LABEL}
              onClick={onRetry}
              data-testid={`${testId}-retry`}
            >
              {FIRST_SEND_FAILED_RETRY_LABEL}
            </NoticeButton>
          )}
          <NoticeButton
            ref={setChooseModelButton}
            variant="primary"
            disabled={busy}
            onClick={onChooseModel}
            data-testid={`${testId}-choose-model`}
          >
            {FIRST_SEND_FAILED_CHOOSE_MODEL_LABEL}
          </NoticeButton>
        </>
      }
    >
      {message}
    </Notice>
  );
}
