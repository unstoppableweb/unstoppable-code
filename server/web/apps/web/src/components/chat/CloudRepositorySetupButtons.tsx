'use client';

import type { JSX } from 'react';
import { NoticeButton } from '@canopy/ui-shared/components';
import { CLOUD_REPOSITORY_SETUP_COPY } from './cloud-workspace-create-payload';
import type { CloudRepositorySetupController } from './use-cloud-repository-setup';

// ---------------------------------------------------------------------------
// Check again and Retry setup for a repository project's setup (REG-3021): the
// two controls Add project's outcome view and the Repository settings tab
// share, so they word, order and disable themselves the same way.
//
// Check again is offered only when the bounded wait ended or the setup could
// not be read; Retry setup only when the setup offers it (`canRetry`). The
// pressed control keeps `aria-disabled` rather than `disabled` while its
// request runs, so a focused button stays focused and its busy label is read
// out. Nothing here sends anything by itself.
// ---------------------------------------------------------------------------

export interface CloudRepositorySetupButtonsProps {
  readonly setup: CloudRepositorySetupController;
  /** Show Check again (the wait ended, or the setup could not be read). */
  readonly offerCheck: boolean;
  /** `<prefix>-check-again` and `<prefix>-retry-setup`. */
  readonly testIdPrefix: string;
}

/** Whether the setup state asks for Check again. */
export function setupOffersCheck(
  phase: CloudRepositorySetupController['phase'],
): boolean {
  return phase === 'stalled' || phase === 'unavailable';
}

export function CloudRepositorySetupButtons({
  setup,
  offerCheck,
  testIdPrefix,
}: CloudRepositorySetupButtonsProps): JSX.Element {
  const idle = setup.busy === null;
  return (
    <>
      {offerCheck ? (
        <NoticeButton
          variant={setup.canRetry ? 'secondary' : 'primary'}
          data-testid={`${testIdPrefix}-check-again`}
          aria-disabled={!idle || undefined}
          busy={setup.busy === 'checking'}
          busyLabel={CLOUD_REPOSITORY_SETUP_COPY.checking}
          onClick={() => {
            if (idle) setup.refresh();
          }}
        >
          {CLOUD_REPOSITORY_SETUP_COPY.checkAgain}
        </NoticeButton>
      ) : null}
      {setup.canRetry ? (
        <NoticeButton
          variant="primary"
          data-testid={`${testIdPrefix}-retry-setup`}
          aria-disabled={!idle || undefined}
          busy={setup.busy === 'retrying'}
          busyLabel={CLOUD_REPOSITORY_SETUP_COPY.retrying}
          onClick={() => {
            if (idle) setup.retry();
          }}
        >
          {CLOUD_REPOSITORY_SETUP_COPY.retrySetup}
        </NoticeButton>
      ) : null}
    </>
  );
}
