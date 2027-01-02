'use client';

import type { JSX } from 'react';
import { TimeslotIcon } from '../icons/AppIcons';
import { Notice, NoticeButton } from '../primitives/Notice';
import {
  MODEL_LIBRARY_UNLOCK_COPY,
  modelLibraryPendingBody,
} from './creditsPromptCopy';

export type ModelUnlockPendingPhase = 'waiting' | 'timed-out';

export interface ModelUnlockPendingNoticeProps {
  readonly phase: ModelUnlockPendingPhase;
  readonly modelLabel?: string;
  readonly checking?: boolean;
  readonly onCheckNow: () => void;
  readonly onDismiss?: () => void;
  readonly dataTestId?: string;
}

export function ModelUnlockPendingNotice({
  phase,
  modelLabel,
  checking = false,
  onCheckNow,
  onDismiss,
  dataTestId = 'model-unlock-pending-notice',
}: ModelUnlockPendingNoticeProps): JSX.Element {
  const waiting = phase === 'waiting';
  return (
    <Notice
      intent={waiting ? 'neutral' : 'attention'}
      {...(waiting
        ? { icon: <TimeslotIcon size={16} aria-hidden="true" /> }
        : {})}
      title={
        waiting
          ? MODEL_LIBRARY_UNLOCK_COPY.pendingTitle
          : MODEL_LIBRARY_UNLOCK_COPY.timedOutTitle
      }
      {...(onDismiss === undefined
        ? {}
        : {
            detail: MODEL_LIBRARY_UNLOCK_COPY.dismissHelp,
            onDismiss,
            dismissLabel: MODEL_LIBRARY_UNLOCK_COPY.dismissPaymentAction,
            dismissTestId: 'model-unlock-pending-dismiss',
          })}
      actions={
        <NoticeButton
          variant={waiting ? 'secondary' : 'primary'}
          data-testid="model-unlock-pending-check-now"
          busy={checking}
          busyLabel={MODEL_LIBRARY_UNLOCK_COPY.checkingAction}
          onClick={onCheckNow}
        >
          {MODEL_LIBRARY_UNLOCK_COPY.checkNowAction}
        </NoticeButton>
      }
      data-testid={dataTestId}
      data-phase={phase}
    >
      {waiting
        ? modelLibraryPendingBody(modelLabel)
        : MODEL_LIBRARY_UNLOCK_COPY.timedOutBody}
    </Notice>
  );
}
