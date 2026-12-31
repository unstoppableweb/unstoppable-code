'use client';

import type { JSX } from 'react';
import {
  ActivityCardNote,
  useInActivityCard,
} from '@canopy/ui-shared/components';
import type { RemoteControlPrStatus } from '@canopy/protocol/remote-control/shell';
import { PullRequestSectionBody } from '../PullRequestSectionBody';
import { remoteControlPrStatusToSectionModel } from '../remote-control-pr-section-mapper';
import { PullRequestReviewApprovalNotice } from '../ReviewApprovalLinkNotice';

export interface PullRequestSectionProps {
  readonly prStatus: RemoteControlPrStatus | undefined;
  readonly reviewApproval?: {
    readonly runOwner: string;
    readonly brandName: string;
  };
}

export function PullRequestSection({
  prStatus,
  reviewApproval,
}: PullRequestSectionProps): JSX.Element {
  const model = remoteControlPrStatusToSectionModel(prStatus);
  const hasPr = model.repos?.some((repo) => repo.status !== null) ?? false;
  const refreshError = prStatus?.refreshError;
  const inCard = useInActivityCard();

  if (inCard) {
    const empty =
      !hasPr && !model.isCreating && model.creationProgress === undefined;
    if (empty) {
      return refreshError === undefined ? (
        <ActivityCardNote testId="activity-pr-empty">
          No pull request.
        </ActivityCardNote>
      ) : (
        <ActivityCardNote tone="warning" testId="activity-pr-error">
          {refreshError}
        </ActivityCardNote>
      );
    }
  }

  if (!hasPr && !model.isCreating && model.creationProgress === undefined) {
    return refreshError === undefined ? (
      <p className="text-xs fg-secondary" data-testid="activity-pr-empty">
        No pull request.
      </p>
    ) : (
      <p className="text-xs fg-warning" data-testid="activity-pr-error">
        {refreshError}
      </p>
    );
  }

  return (
    <div data-testid="activity-pr">
      {refreshError !== undefined &&
        (inCard ? (
          <ActivityCardNote tone="warning" testId="activity-pr-error">
            {`${refreshError} Showing the last status read.`}
          </ActivityCardNote>
        ) : (
          <p
            className="pb-2 text-xs fg-warning"
            data-testid="activity-pr-error"
          >
            {refreshError} Showing the last status read.
          </p>
        ))}
      <PullRequestSectionBody
        repos={model.repos}
        isCreating={model.isCreating}
        creationProgress={model.creationProgress}
        {...(reviewApproval === undefined
          ? {}
          : {
              renderReviewNotice: (repo) =>
                repo.status === null ? null : (
                  <PullRequestReviewApprovalNotice
                    runOwner={reviewApproval.runOwner}
                    prUrl={repo.status.prUrl}
                    prState={repo.status.state}
                    brandName={reviewApproval.brandName}
                  />
                ),
            })}
      />
    </div>
  );
}
