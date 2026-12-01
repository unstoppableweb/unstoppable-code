'use client';

import type { JSX } from 'react';
import { SharedContainerOwnerDepartureFeedback } from '@canopy/ui-shared/components';
import type { SharedContainerOwnerDepartures } from './use-shared-container-owner-departures';

/** Both account views offer the same recovery for their shared request state. */
export function SharedContainerOwnerDeparturesFeedback({
  error,
  retry,
  retrying,
}: Pick<
  SharedContainerOwnerDepartures,
  'error' | 'retry' | 'retrying'
>): JSX.Element | null {
  if (error === null) return null;
  return (
    <SharedContainerOwnerDepartureFeedback
      kind={error.kind}
      retrying={retrying}
      onRetry={(): void => {
        void retry();
      }}
    />
  );
}
