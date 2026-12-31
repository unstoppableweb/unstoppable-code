'use client';

import type { JSX } from 'react';
import { Notice, NoticeButton } from '@canopy/ui-shared';

export interface OrgRepositoryOwnerNoticeCopyInput {
  readonly repositoryName: string;
  readonly organizationName: string;
  readonly currentScopeName: string;
}

export interface OrgRepositoryOwnerNoticeCopy {
  readonly title: string;
  readonly message: string;
  readonly addLabel: string;
  readonly continueLabel: string;
}

export function orgRepositoryOwnerNoticeCopy({
  repositoryName,
  organizationName,
  currentScopeName,
}: OrgRepositoryOwnerNoticeCopyInput): OrgRepositoryOwnerNoticeCopy {
  return {
    title: `${organizationName} has set up ${repositoryName}.`,
    message: `Adding it to ${currentScopeName} leaves out its skills, connectors and shared settings.`,
    addLabel: `Add to ${organizationName}`,
    continueLabel: `Add to ${currentScopeName}`,
  };
}

export function orgRepositoryOwnerSwitchFailure(
  organizationName: string,
): string {
  return `Couldn't switch to ${organizationName}. Try again.`;
}

export interface OrgRepositoryOwnerNoticeProps extends OrgRepositoryOwnerNoticeCopyInput {
  readonly onAddToOrganization: () => void;
  readonly onContinue: () => void;
  readonly pending?: boolean;
  readonly className?: string;
  readonly 'data-testid'?: string;
}

export function OrgRepositoryOwnerNotice({
  repositoryName,
  organizationName,
  currentScopeName,
  onAddToOrganization,
  onContinue,
  pending = false,
  className,
  'data-testid': testId = 'add-workspace-org-owner-notice',
}: OrgRepositoryOwnerNoticeProps): JSX.Element {
  const copy = orgRepositoryOwnerNoticeCopy({
    repositoryName,
    organizationName,
    currentScopeName,
  });
  return (
    <Notice
      intent="attention"
      data-testid={testId}
      className={className}
      title={copy.title}
      actions={
        <>
          <NoticeButton
            data-testid={`${testId}-continue`}
            disabled={pending}
            onClick={onContinue}
          >
            {copy.continueLabel}
          </NoticeButton>
          <NoticeButton
            variant="primary"
            data-testid={`${testId}-add`}
            disabled={pending}
            onClick={onAddToOrganization}
          >
            {copy.addLabel}
          </NoticeButton>
        </>
      }
    >
      {copy.message}
    </Notice>
  );
}
