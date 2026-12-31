'use client';

import type { JSX } from 'react';
import { NoticeButton } from '@canopy/ui-shared/components';
import { CLOUD_REPOSITORY_SETUP_COPY } from './cloud-workspace-create-payload';
import type { CloudRepositorySetupController } from './use-cloud-repository-setup';

export interface CloudRepositorySetupButtonsProps {
  readonly setup: CloudRepositorySetupController;
  readonly offerCheck: boolean;
  readonly testIdPrefix: string;
}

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
