import {
  CircleCheckIcon,
  CircleXIcon,
  FileDiff,
  GitBranchCompactIcon,
  GitDraftIcon,
  GitMergeConflictIcon,
  GitMergeIcon,
  GitMergeQueueIcon,
  GitPullRequestClosedIcon,
  GitPullRequestIcon,
} from '../icons/AppIcons';
import { OPERATIONAL_STATUS_COLORS } from '../lib/operational-status-colors';

export type WorktreePrBadgeCheckStatus =
  | 'passing'
  | 'failing'
  | 'pending'
  | 'neutral'
  | 'none';

export type WorktreeRowMergeQueuePhase =
  | 'queued'
  | 'awaiting_checks'
  | 'mergeable'
  | 'locked'
  | 'unmergeable'
  | 'unknown';

export interface WorktreeRowPrStatus {
  state: 'open' | 'merged' | 'closed' | 'draft';
  checkStatus?: WorktreePrBadgeCheckStatus;
  reviewStatus?: 'approved' | 'changes_requested' | 'pending' | 'none';
  isMergeReady?: boolean;
  url?: string;
  label?: string;
  title?: string;
  description?: string;
  ciStatus?: WorktreePrBadgeCheckStatus;
  unresolvedCommentCount?: number;
  hasConflicts?: boolean;
  inMergeQueue?: boolean;
  mergeQueuePosition?: number;
  mergeQueuePhase?: WorktreeRowMergeQueuePhase;
}

export function isPrStatusInMergeQueue(status: WorktreeRowPrStatus): boolean {
  return status.state === 'open' && status.inMergeQueue === true;
}

export function prHasSuccessIndicator(
  pr: WorktreeRowPrStatus | undefined,
): boolean {
  const checks = pr?.ciStatus ?? pr?.checkStatus;
  return (
    pr?.state === 'open' &&
    !pr.hasConflicts &&
    !isPrStatusInMergeQueue(pr) &&
    pr.reviewStatus !== 'changes_requested' &&
    checks !== 'pending' &&
    checks !== 'failing' &&
    (checks === 'passing' ||
      pr.reviewStatus === 'approved' ||
      pr.isMergeReady === true)
  );
}

export function prStatusColorClass(
  status: WorktreeRowPrStatus,
  neutralColor: 'fg-secondary' | 'fg-tertiary' = 'fg-secondary',
): string {
  if (status.state === 'merged') return 'fg-purple';
  if (status.state === 'closed' || status.hasConflicts === true) {
    return 'fg-destructive';
  }
  if (isPrStatusInMergeQueue(status)) return 'fg-warning';
  if (
    status.checkStatus === 'failing' ||
    status.reviewStatus === 'changes_requested'
  ) {
    return 'fg-destructive';
  }
  return neutralColor;
}

export type WorktreePrIconKind =
  | 'pull-request'
  | 'passing'
  | 'draft'
  | 'merged'
  | 'closed'
  | 'failing'
  | 'merge-conflict'
  | 'merge-queue';

export function prStatusIconKind(
  status: WorktreeRowPrStatus,
): WorktreePrIconKind {
  if (status.hasConflicts === true) return 'merge-conflict';
  if (isPrStatusInMergeQueue(status)) return 'merge-queue';
  if (status.state === 'merged') return 'merged';
  if (status.state === 'closed') return 'closed';
  if (status.state === 'draft') return 'draft';
  if (
    status.checkStatus === 'failing' ||
    status.reviewStatus === 'changes_requested'
  ) {
    return 'failing';
  }
  if (status.checkStatus === 'passing') return 'passing';
  return 'pull-request';
}

export const PR_STATUS_ICONS = {
  'pull-request': GitPullRequestIcon,
  passing: GitBranchCompactIcon,
  draft: GitDraftIcon,
  merged: GitMergeIcon,
  closed: GitPullRequestClosedIcon,
  failing: GitPullRequestClosedIcon,
  'merge-conflict': GitMergeConflictIcon,
  'merge-queue': GitMergeQueueIcon,
} satisfies Record<WorktreePrIconKind, typeof GitPullRequestIcon>;

export type PrStatusLineKind =
  | 'merge-conflict'
  | 'merge-queue'
  | 'merged'
  | 'closed'
  | 'draft'
  | 'checks-failing'
  | 'changes-requested'
  | 'checks-running'
  | 'checks-passing'
  | 'open';

export function prStatusLineKind(
  status: WorktreeRowPrStatus,
): PrStatusLineKind {
  if (status.hasConflicts === true) return 'merge-conflict';
  if (isPrStatusInMergeQueue(status)) return 'merge-queue';
  if (status.state === 'merged') return 'merged';
  if (status.state === 'closed') return 'closed';
  if (status.state === 'draft') return 'draft';
  if (status.checkStatus === 'failing') return 'checks-failing';
  if (status.reviewStatus === 'changes_requested') return 'changes-requested';
  if (status.checkStatus === 'pending') return 'checks-running';
  if (status.checkStatus === 'passing') return 'checks-passing';
  return 'open';
}

const PENDING_INK = 'fg-warning-strong';

export const PR_STATUS_LINES = {
  'merge-conflict': {
    label: 'Merge conflicts',
    Icon: GitMergeConflictIcon,
    ink: OPERATIONAL_STATUS_COLORS.failed.foreground,
  },
  'merge-queue': {
    label: 'In merge queue',
    Icon: GitMergeQueueIcon,
    ink: PENDING_INK,
  },
  merged: {
    label: 'Merged',
    Icon: GitMergeIcon,
    ink: OPERATIONAL_STATUS_COLORS.merged.foreground,
  },
  closed: {
    label: 'Closed',
    Icon: GitPullRequestClosedIcon,
    ink: OPERATIONAL_STATUS_COLORS.failed.foreground,
  },
  draft: {
    label: 'Draft',
    Icon: GitDraftIcon,
    ink: OPERATIONAL_STATUS_COLORS.paused.foreground,
  },
  'checks-failing': {
    label: 'Checks failing',
    Icon: CircleXIcon,
    ink: OPERATIONAL_STATUS_COLORS.failed.foreground,
  },
  'changes-requested': {
    label: 'Changes requested',
    Icon: FileDiff,
    ink: OPERATIONAL_STATUS_COLORS.failed.foreground,
  },
  'checks-running': { label: 'Checks running', Icon: null, ink: PENDING_INK },
  'checks-passing': {
    label: 'Checks passing',
    Icon: CircleCheckIcon,
    ink: OPERATIONAL_STATUS_COLORS.success.foreground,
  },
  open: {
    label: 'Open',
    Icon: GitPullRequestIcon,
    ink: OPERATIONAL_STATUS_COLORS.paused.foreground,
  },
} satisfies Record<
  PrStatusLineKind,
  { label: string; Icon: typeof GitPullRequestIcon | null; ink: string }
>;
