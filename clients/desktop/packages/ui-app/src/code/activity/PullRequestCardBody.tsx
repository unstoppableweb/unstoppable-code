'use client';

import type { PullRequestActivityRow } from '@canopy/protocol/pull-requests';
import { Fragment, useState, type JSX, type ReactNode } from 'react';
import {
  ActivityCardGroup,
  GroupedDiffStats,
  ActivityCardIconAction,
  ActivityCardItem,
  ActivityCardNote,
  ActivityCardState,
  StatusGlyph,
} from '@canopy/ui-shared/components';
import {
  ChevronDownIcon,
  ChevronRightIcon,
  MessageIcon,
  WarningIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { PR_STATUS_LINES } from '@canopy/ui-shared/components';
import { OPERATIONAL_STATUS_COLORS } from '@canopy/ui-shared/lib';
import { PR_PHASE_LABELS, type StatusGlyphState } from '@canopy/ui-shared/lib';
import type {
  PullRequestSectionCheckDetail,
  PullRequestSectionCreationProgress,
  PullRequestSectionCreationStep,
  PullRequestSectionPrState,
  PullRequestSectionPrStatus,
  PullRequestSectionRepo,
  PullRequestSectionReviewStatus,
} from './PullRequestSectionBody';

// The Activity card's form of the Pull requests section: per repository a
// quiet group label, the pull request as one row, then one row each for the
// checks that need attention, the passing checks as one row, reviews,
// a merge conflict and comments. The host's rows (the desktop's Split PR,
// single-repository only) follow the first pull request, and the review
// approval notices close the section. The side panel keeps its rich body.

const PR_STATE_LABELS: Readonly<Record<PullRequestSectionPrState, string>> = {
  open: 'Open',
  draft: 'Draft',
  closed: 'Closed',
  merged: 'Merged',
};

const REVIEW_ROWS: Readonly<
  Record<
    PullRequestSectionReviewStatus,
    { readonly glyph: StatusGlyphState; readonly label: string }
  >
> = {
  approved: { glyph: 'done', label: 'Approved' },
  changes_requested: { glyph: 'needs-you', label: 'Changes requested' },
  pending: { glyph: 'queued', label: 'Pending review' },
  none: { glyph: 'queued', label: 'No reviews' },
};

/** Opens a GitHub page the way the side panel's links do (a new window). */
function openExternal(url: string): void {
  window.open(url, '_blank', 'noopener,noreferrer');
}

function CheckRows({
  checks,
}: {
  readonly checks: readonly PullRequestSectionCheckDetail[];
}): JSX.Element {
  const attention = checks.filter(
    (check) => check.status === 'failing' || check.status === 'pending',
  );
  // Failing first, then running, in GitHub's order within each.
  const ordered = [
    ...attention.filter((check) => check.status === 'failing'),
    ...attention.filter((check) => check.status === 'pending'),
  ];
  const settled = checks.length - attention.length;
  return (
    <>
      {ordered.map((check, index) => {
        const url = check.detailsUrl;
        return (
          <ActivityCardItem
            key={`${check.name}::${String(index)}`}
            icon={
              <StatusGlyph
                state={check.status === 'failing' ? 'failed' : 'running'}
              />
            }
            label={check.name}
            title={check.name}
            onClick={url ? (): void => openExternal(url) : undefined}
            testId="activity-pr-check"
          />
        );
      })}
      {settled > 0 ? (
        <ActivityCardItem
          icon={<StatusGlyph state="done" />}
          label={`${String(settled)} ${settled === 1 ? 'check' : 'checks'}`}
          testId="activity-pr-checks-settled"
        />
      ) : null}
    </>
  );
}

function PullRequestRows({
  status,
}: {
  readonly status: PullRequestSectionPrStatus | PullRequestActivityRow;
}): JSX.Element {
  const [expanded, setExpanded] = useState(false);
  const review =
    'reviewStatus' in status ? REVIEW_ROWS[status.reviewStatus] : undefined;
  const label = `#${String(status.prNumber)} ${status.title}`;
  const description = `${label} · ${PR_STATE_LABELS[status.state]}`;
  const openPr =
    status.prUrl === '' ? undefined : (): void => openExternal(status.prUrl);
  const { Icon, ink } = PR_STATUS_LINES[status.state];
  const { additions, deletions } = status;
  const known = additions !== undefined && deletions !== undefined;
  const hasDetails =
    'checkDetails' in status &&
    status.state !== 'merged' &&
    (status.checkDetails.length > 0 ||
      status.reviewStatus !== 'none' ||
      status.hasConflicts ||
      status.commentCount > 0);
  return (
    <>
      <ActivityCardItem
        icon={
          <Icon
            className={
              status.state === 'open'
                ? OPERATIONAL_STATUS_COLORS.success.foreground
                : ink
            }
          />
        }
        label={label}
        title={description}
        ariaLabel={
          known
            ? `${description}, ${additions} additions, ${deletions} deletions`
            : description
        }
        onClick={openPr}
        testId="pr-status-badge"
        actions={
          hasDetails ? (
            <ActivityCardIconAction
              label={`${expanded ? 'Hide' : 'Show'} checks and reviews for #${status.prNumber}`}
              onClick={() => setExpanded(!expanded)}
            >
              {expanded ? <ChevronDownIcon /> : <ChevronRightIcon />}
            </ActivityCardIconAction>
          ) : undefined
        }
      >
        {known ? (
          <GroupedDiffStats insertions={additions} deletions={deletions} />
        ) : null}
      </ActivityCardItem>
      {!hasDetails || !expanded || !review ? null : (
        <>
          <CheckRows checks={status.checkDetails} />
          <ActivityCardItem
            icon={<StatusGlyph state={review.glyph} />}
            label="Reviews"
          >
            <ActivityCardState>{review.label}</ActivityCardState>
          </ActivityCardItem>
          {status.hasConflicts ? (
            <ActivityCardItem
              icon={<WarningIcon />}
              label="Merge conflict"
              onClick={openPr}
            >
              <ActivityCardState tone="warning">Resolve</ActivityCardState>
            </ActivityCardItem>
          ) : null}
          {status.commentCount > 0 ? (
            <ActivityCardItem
              icon={<MessageIcon />}
              label="Comments"
              onClick={openPr}
            >
              <ActivityCardState>
                {String(status.commentCount)}
              </ActivityCardState>
            </ActivityCardItem>
          ) : null}
        </>
      )}
    </>
  );
}

function creationGlyph(phase: PullRequestSectionCreationStep['phase']): {
  readonly glyph: StatusGlyphState;
  readonly label: string;
} {
  if (phase === 'error') {
    return { glyph: 'failed', label: 'Pull request not created' };
  }
  if (phase === 'done') return { glyph: 'done', label: 'Pull request created' };
  return { glyph: 'running', label: 'Creating pull request' };
}

function CreationRows({
  steps,
  currentPhase,
}: {
  readonly steps: readonly PullRequestSectionCreationStep[];
  readonly currentPhase: PullRequestSectionCreationStep['phase'];
}): JSX.Element {
  const row = creationGlyph(currentPhase);
  const error = steps.find(
    (step) => step.phase === 'error' && step.error,
  )?.error;
  const working = currentPhase !== 'done' && currentPhase !== 'error';
  return (
    <>
      <ActivityCardItem
        icon={<StatusGlyph state={row.glyph} />}
        label={row.label}
        testId="activity-pr-creation"
      >
        {working && currentPhase !== 'creating_pr' ? (
          <ActivityCardState>{PR_PHASE_LABELS[currentPhase]}</ActivityCardState>
        ) : null}
      </ActivityCardItem>
      {error === undefined ? null : (
        <ActivityCardNote tone="warning">{error}</ActivityCardNote>
      )}
    </>
  );
}

interface CreationGroup {
  readonly repoName: string;
  readonly steps: readonly PullRequestSectionCreationStep[];
  readonly currentPhase: PullRequestSectionCreationStep['phase'];
}

function creationGroups(progress: PullRequestSectionCreationProgress): {
  readonly groups: readonly CreationGroup[];
  readonly skipped: readonly string[];
} {
  const skipped: string[] = [];
  const byRepo = new Map<string, PullRequestSectionCreationStep[]>();
  for (const step of progress.steps) {
    if (!step.repoName) continue;
    if (step.phase === 'skipped') {
      skipped.push(step.repoName);
      continue;
    }
    const bucket = byRepo.get(step.repoName) ?? [];
    bucket.push(step);
    byRepo.set(step.repoName, bucket);
  }
  const groups = [...byRepo].map(([repoName, steps]): CreationGroup => {
    const last = steps[steps.length - 1];
    return {
      repoName,
      steps,
      currentPhase: last === undefined ? progress.currentPhase : last.phase,
    };
  });
  return { groups, skipped };
}

export interface PullRequestCardBodyProps {
  readonly repos?: readonly PullRequestSectionRepo[];
  readonly isCreating: boolean;
  readonly creationProgress?: PullRequestSectionCreationProgress;
  readonly renderReviewNotice?: (repo: PullRequestSectionRepo) => ReactNode;
  /** Host rows under the first pull request (the desktop's Split PR). */
  readonly children?: ReactNode;
}

export function PullRequestCardBody({
  repos,
  isCreating,
  creationProgress,
  renderReviewNotice,
  children,
}: PullRequestCardBodyProps): JSX.Element {
  const creating = isCreating || creationProgress !== undefined;
  const { groups, skipped } =
    creationProgress === undefined
      ? { groups: [], skipped: [] }
      : creationGroups(creationProgress);
  const creatingRepoNames = new Set(
    groups
      .filter((group) => isCreating || group.currentPhase === 'error')
      .map((group) => group.repoName),
  );
  // A single-repository creation replaces the pull request until it ends.
  const hideRepos = isCreating && groups.length === 0;
  const shownRepos = hideRepos
    ? []
    : (repos ?? []).filter(
        (repo) => repo.status !== null && !creatingRepoNames.has(repo.repoName),
      );
  // A single-repository creation reports no repository names.
  const unnamedCreation =
    creating &&
    groups.length === 0 &&
    !(creationProgress?.currentPhase === 'done' && shownRepos.length > 0);
  return (
    <div className="flex flex-col" data-testid="activity-pr">
      {shownRepos.map((repo, index) =>
        repo.status === null ? null : (
          <div key={repo.repoId} className="flex flex-col">
            {shownRepos.length > 1 ? (
              <ActivityCardGroup>{repo.repoName}</ActivityCardGroup>
            ) : null}
            <PullRequestRows key={repo.status.prNumber} status={repo.status} />
            {repo.status.relatedPullRequests?.map((row) => (
              <PullRequestRows key={row.prNumber} status={row} />
            ))}
            {index === 0 ? children : null}
          </div>
        ),
      )}
      {groups
        .filter((group) => creatingRepoNames.has(group.repoName))
        .map((group) => (
          <div key={group.repoName} className="flex flex-col">
            <ActivityCardGroup>{group.repoName}</ActivityCardGroup>
            <CreationRows
              steps={group.steps}
              currentPhase={group.currentPhase}
            />
          </div>
        ))}
      {unnamedCreation && creationProgress !== undefined ? (
        <CreationRows
          steps={creationProgress.steps}
          currentPhase={creationProgress.currentPhase}
        />
      ) : unnamedCreation ? (
        <ActivityCardItem
          icon={<StatusGlyph state="running" />}
          label="Creating pull request"
          testId="activity-pr-creation"
        />
      ) : null}
      {skipped.length > 0 ? (
        <ActivityCardNote>
          {`Skipped ${String(skipped.length)} ${skipped.length === 1 ? 'repo' : 'repos'} with no changes: ${skipped.join(', ')}`}
        </ActivityCardNote>
      ) : null}
      {shownRepos.length === 0 ? children : null}
      {renderReviewNotice === undefined
        ? null
        : shownRepos.map((repo) => (
            <Fragment key={repo.repoId}>{renderReviewNotice(repo)}</Fragment>
          ))}
    </div>
  );
}
