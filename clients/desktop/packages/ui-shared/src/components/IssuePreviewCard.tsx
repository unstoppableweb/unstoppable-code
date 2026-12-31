import type { JSX } from 'react';
import type {
  IssuePreviewData,
  IssueStatusType,
} from '@canopy/protocol/reference-previews';
import { formatRelativeTime } from '../lib/format-relative-time';
import {
  IssueBacklogIcon,
  IssueCanceledIcon,
  IssueDoneIcon,
  IssueInProgressIcon,
  IssueInReviewIcon,
  IssueTodoIcon,
} from '../icons/IssueStatusIcons';
import { Skeleton } from '../primitives/Skeleton';
import {
  ReferenceHoverCard,
  type ReferenceHoverCardIcon,
} from './ReferenceHoverCard';

export type IssuePreviewCardView =
  | { readonly status: 'loading' }
  | {
      readonly status: 'ready';
      readonly preview: IssuePreviewData;
      readonly checkedAt: number;
      readonly stale: boolean;
    }
  | {
      readonly status: 'unavailable';
      readonly reason: 'disconnected' | 'unavailable' | 'failed';
    };

export interface IssuePreviewCardTracker {
  readonly id: string;
  readonly label: string;
}

function unavailableCopy(
  reason: 'disconnected' | 'unavailable' | 'failed',
  label: string,
): string {
  switch (reason) {
    case 'disconnected':
      return `Connect ${label} in Settings to preview this issue`;
    case 'failed':
      return `Couldn’t reach ${label}`;
    case 'unavailable':
      return 'Preview unavailable';
  }
}

export interface IssueStatusGlyph {
  readonly Icon: ReferenceHoverCardIcon;
  readonly ink: string;
  readonly labelInk?: string;
}

export function issueStatusGlyph(
  type: IssueStatusType | null | undefined,
  name: string | null,
): IssueStatusGlyph | null {
  switch (type) {
    case 'backlog':
      return {
        Icon: IssueBacklogIcon,
        ink: 'fg-quaternary',
        labelInk: 'fg-primary',
      };
    case 'triage':
    case 'unstarted':
      return {
        Icon: IssueTodoIcon,
        ink: 'fg-secondary',
        labelInk: 'fg-primary',
      };
    case 'started':
      return name !== null && /review/i.test(name)
        ? { Icon: IssueInReviewIcon, ink: 'fg-success' }
        : { Icon: IssueInProgressIcon, ink: 'fg-warning' };
    case 'completed':
      return { Icon: IssueDoneIcon, ink: 'fg-purple' };
    case 'canceled':
      return { Icon: IssueCanceledIcon, ink: 'fg-quaternary' };
    default:
      return null;
  }
}

function ReadyCard({
  preview,
  stale,
  checkedAt,
  testId,
}: {
  preview: IssuePreviewData;
  stale: boolean;
  checkedAt: number;
  testId: string;
}): JSX.Element {
  const glyph = issueStatusGlyph(preview.statusType, preview.status);
  return (
    <ReferenceHoverCard
      testId={testId}
      icon={glyph?.Icon ?? IssueTodoIcon}
      ink={glyph?.ink ?? 'fg-secondary'}
      leadInk={glyph ? glyph.labelInk : 'fg-primary'}
      lead={preview.status ?? 'No status'}
      context={[preview.identifier]}
      trailing={
        <span className="tabular-nums">
          {formatRelativeTime(preview.updatedAt)}
        </span>
      }
      title={preview.title}
      note={
        stale ? (
          <span className="-mt-1 text-2xs fg-tertiary">
            Checked {formatRelativeTime(checkedAt)}
          </span>
        ) : undefined
      }
      person={preview.assignee ?? 'Unassigned'}
      personImage={preview.assigneeAvatarUrl}
    />
  );
}

function sampleIssue(identifier: string, label: string): IssuePreviewData {
  return {
    identifier,
    title: `Keep the card the same size while its preview loads from ${label}`,
    url: '',
    description: null,
    status: 'In progress',
    statusType: 'started',
    assignee: 'Assignee name',
    assigneeAvatarUrl: null,
    project: null,
    updatedAt: new Date(0).toISOString(),
  };
}

export function IssuePreviewCard({
  identifier,
  tracker,
  view,
}: {
  identifier: string;
  tracker: IssuePreviewCardTracker;
  view: IssuePreviewCardView;
}): JSX.Element {
  const testId = `${tracker.id}-issue-preview-card`;
  if (view.status === 'loading') {
    return (
      <Skeleton
        loading
        label="Loading preview"
        testId={`${tracker.id}-issue-preview-skeleton`}
      >
        <ReadyCard
          preview={sampleIssue(identifier, tracker.label)}
          stale={false}
          checkedAt={0}
          testId={testId}
        />
      </Skeleton>
    );
  }
  if (view.status !== 'ready') {
    return (
      <div className="flex min-w-0 flex-col gap-0.5 text-xs" aria-live="polite">
        <span className="font-mono text-2xs fg-secondary">{identifier}</span>
        <span className="fg-secondary">
          {unavailableCopy(view.reason, tracker.label)}
        </span>
      </div>
    );
  }
  return (
    <ReadyCard
      preview={view.preview}
      stale={view.stale}
      checkedAt={view.checkedAt}
      testId={testId}
    />
  );
}
