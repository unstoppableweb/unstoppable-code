'use client';

import type { JSX } from 'react';
import { aiCreditsArrivalTitle } from './aiCreditsArrival';
import { MODEL_LIBRARY_UNLOCK_COPY } from './creditsPromptCopy';
import { Notice } from '../primitives/Notice';

export interface ModelUnlockConfirmedNoticeProps {
  credits?: number;
  addedCredits?: number;
  modelLabel?: string;
  onDismiss: () => void;
  testId?: string;
}

export function ModelUnlockConfirmedNotice({
  credits,
  addedCredits,
  modelLabel,
  onDismiss,
  testId = 'model-unlock-confirmed-notice',
}: ModelUnlockConfirmedNoticeProps): JSX.Element {
  const hasCredits =
    credits !== undefined && Number.isFinite(credits) && credits > 0;
  const lead = hasCredits
    ? aiCreditsArrivalTitle({
        addedCredits: addedCredits ?? null,
        balanceCredits: credits,
      })
    : MODEL_LIBRARY_UNLOCK_COPY.confirmed;
  const message =
    modelLabel !== undefined && modelLabel.length > 0
      ? MODEL_LIBRARY_UNLOCK_COPY.confirmedModelSelected(modelLabel)
      : hasCredits
        ? MODEL_LIBRARY_UNLOCK_COPY.confirmed
        : undefined;
  return (
    <Notice
      intent="positive"
      data-testid={testId}
      onDismiss={onDismiss}
      dismissLabel={MODEL_LIBRARY_UNLOCK_COPY.dismissConfirmation}
      dismissTestId={`${testId}-dismiss`}
      {...(message !== undefined ? { title: lead } : {})}
    >
      {message ?? lead}
    </Notice>
  );
}
