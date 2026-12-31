'use client';

import {
  ActivityCardItem,
  Badge,
  Button,
  PullRequestHeaderLink,
  PullRequestHeaderStatus,
} from '@canopy/ui-shared/components';
import { Dot, type DotTone } from '@canopy/ui-shared/primitives/Badge';
import type { JSX } from 'react';
import {
  PrBadgeTooltipContent,
  HoverCard,
  Tooltip,
} from '@canopy/ui-shared/components';
import {
  GitDraftIcon,
  GitMergeIcon,
  GitPullRequestClosedIcon,
  GitPullRequestIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { OPERATIONAL_STATUS_COLORS } from '@canopy/ui-shared/lib';
import type {
  PullRequestSectionCheckDetail,
  PullRequestSectionCheckStatus,
  PullRequestSectionPrState,
} from '../activity/PullRequestSectionBody';
import { CheckDetailsList } from './CheckDetailsList';
import { getCheckStatusLabel } from './pull-request-actions-copy';
import type {
  PullRequestActionsPr,
  PullRequestActionsRepo,
} from './pull-request-actions-plan';

interface PrStateBadgeProps {
  readonly state: PullRequestSectionPrState;
  readonly prNumber: number;
  readonly prUrl?: string | null;
}

const PR_STATE_ICON: Record<
  PullRequestSectionPrState,
  { Icon: typeof GitPullRequestIcon; className: string; label: string }
> = {
  open: {
    Icon: GitPullRequestIcon,
    className: OPERATIONAL_STATUS_COLORS.success.foreground,
    label: 'open',
  },
  merged: {
    Icon: GitMergeIcon,
    className: OPERATIONAL_STATUS_COLORS.merged.foreground,
    label: 'merged',
  },
  closed: {
    Icon: GitPullRequestClosedIcon,
    className: OPERATIONAL_STATUS_COLORS.failed.foreground,
    label: 'closed',
  },
  draft: { Icon: GitDraftIcon, className: 'fg-secondary', label: 'draft' },
};

export function PrStateIndicator({
  state,
  prNumber,
  prUrl,
}: PrStateBadgeProps): JSX.Element {
  const { Icon, className: iconClassName, label } = PR_STATE_ICON[state];
  const content = (
    <>
      <Icon size={16} className={`shrink-0 ${iconClassName}`} />#{prNumber}
    </>
  );

  if (prUrl) {
    return (
      <PullRequestHeaderLink
        href={prUrl}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={`Pull request #${prNumber} (${label})`}
      >
        {content}
      </PullRequestHeaderLink>
    );
  }

  return (
    <PullRequestHeaderStatus
      aria-label={`Pull request #${prNumber} (${label})`}
    >
      {content}
    </PullRequestHeaderStatus>
  );
}

interface CiStatusBadgeProps {
  readonly status: PullRequestSectionCheckStatus;
}

const CI_STATUS_DOT: Record<PullRequestSectionCheckStatus, DotTone> = {
  passing: 'success',
  failing: 'danger',
  pending: 'filter',
  neutral: 'filter',
  none: 'filter',
};

export function CiStatusIndicator({ status }: CiStatusBadgeProps): JSX.Element {
  return (
    <PullRequestHeaderStatus
      role="img"
      aria-label={getCheckStatusLabel(status)}
      hover
    >
      <Dot tone={CI_STATUS_DOT[status]} pulse={status === 'pending'} />
      CI
    </PullRequestHeaderStatus>
  );
}

interface CiStatusBadgeWithPopoverProps {
  readonly activityRow?: boolean;
  readonly status: PullRequestSectionCheckStatus;
  readonly checkDetails: readonly PullRequestSectionCheckDetail[];
  readonly badgeTestId?: string;
  readonly popoverTestId?: string;
}

export function CiStatusBadgeWithPopover({
  activityRow = false,
  status,
  checkDetails,
  badgeTestId = 'pr-status-bar-ci-badge',
  popoverTestId = 'pr-status-bar-ci-popover',
}: CiStatusBadgeWithPopoverProps): JSX.Element {
  const badge = activityRow ? (
    <div className="w-full">
      <ActivityCardItem
        testId={badgeTestId}
        icon={
          <span className="inline-flex size-4 items-center justify-center">
            <Dot tone={CI_STATUS_DOT[status]} pulse={status === 'pending'} />
          </span>
        }
        label={getCheckStatusLabel(status)}
      />
    </div>
  ) : (
    <span className="electron-no-drag inline-flex" data-testid={badgeTestId}>
      <CiStatusIndicator status={status} />
    </span>
  );
  if (checkDetails.length === 0) {
    if (activityRow) return badge;
    return <Tooltip label={getCheckStatusLabel(status)}>{badge}</Tooltip>;
  }
  return (
    <HoverCard
      interactive
      triggerWrapperClassName={activityRow ? 'w-full' : undefined}
      placement="below-start"
      elevation="menu"
      surfacePadding="card"
      surfaceClassName="min-w-65 max-w-105"
      dataTestId={popoverTestId}
      content={<CheckDetailsList checkDetails={checkDetails} scrollable />}
    >
      {badge}
    </HoverCard>
  );
}

export function PullRequestStateBadgeWithTooltip({
  pr,
  dataTestId = 'pr-status-bar-pr-tooltip',
}: {
  readonly pr: PullRequestActionsPr;
  readonly dataTestId?: string;
}): JSX.Element {
  return (
    <HoverCard
      dataTestId={dataTestId}
      surfaceClassName="min-w-65 max-w-85"
      surfacePadding="card"
      disabled={!pr.tooltip}
      content={pr.tooltip ? <PrBadgeTooltipContent pr={pr.tooltip} /> : null}
    >
      <PrStateIndicator state={pr.state} prNumber={pr.number} prUrl={pr.url} />
    </HoverCard>
  );
}

function RepoPrStatusRow({
  repo,
  pr,
}: {
  readonly repo: PullRequestActionsRepo;
  readonly pr: PullRequestActionsPr;
}): JSX.Element {
  return (
    <div className="flex items-center gap-2 text-xs">
      <span className="min-w-0 flex-1 truncate fg-primary">
        {repo.repoName}
      </span>
      <PullRequestStateBadgeWithTooltip
        pr={pr}
        dataTestId={`pr-status-bar-repo-pr-tooltip-${repo.repoId}`}
      />
      <CiStatusBadgeWithPopover
        status={pr.checkStatus}
        checkDetails={pr.checkDetails}
        badgeTestId={`pr-status-bar-repo-ci-badge-${repo.repoId}`}
        popoverTestId={`pr-status-bar-repo-ci-popover-${repo.repoId}`}
      />
    </div>
  );
}

export function MultiRepoPrControl({
  openRepos,
  onOpen,
}: {
  readonly openRepos: readonly PullRequestActionsRepo[];
  readonly onOpen: () => void;
}): JSX.Element {
  return (
    <HoverCard
      interactive
      triggerOpenKeys={['ArrowDown']}
      disabled={openRepos.length === 0}
      placement="below-start"
      elevation="menu"
      surfacePadding="card"
      surfaceClassName="min-w-70 max-w-120"
      dataTestId="pr-status-bar-repo-popover"
      content={
        <div className="flex flex-col gap-1.5">
          <div className="text-3xs font-medium fg-secondary">Pull requests</div>
          {openRepos.map((repo) =>
            repo.pr === null ? null : (
              <RepoPrStatusRow key={repo.repoId} repo={repo} pr={repo.pr} />
            ),
          )}
        </div>
      }
    >
      <Button
        variant="ghost"
        size="compact"
        onClick={onOpen}
        className="electron-no-drag"
      >
        <Badge
          tone={
            openRepos.every((repo) => repo.pr?.state === 'merged')
              ? 'special'
              : 'success'
          }
        >
          {openRepos.length} {openRepos.length === 1 ? 'PR' : 'PRs'}
        </Badge>
      </Button>
    </HoverCard>
  );
}
