'use client';

import type { JSX } from 'react';
import { Notice } from '../primitives/Notice';
import { CopyDetailsButton } from '../primitives/CopyDetailsButton';

export interface ModelSelectionFailure {
  message: string;
  reported: boolean;
}

export function ModelSelectionNotice({
  failure,
  onDismiss,
}: {
  failure: ModelSelectionFailure | undefined;
  onDismiss?: () => void;
}): JSX.Element | null {
  if (!failure) return null;
  return (
    <Notice
      data-testid="model-selection-failure"
      intent="attention"
      {...(onDismiss !== undefined ? { onDismiss } : {})}
      actions={<CopyDetailsButton details={failure.message} />}
      title={
        failure.reported
          ? "Couldn't change the model"
          : 'Model change not confirmed'
      }
    >
      {null}
    </Notice>
  );
}
