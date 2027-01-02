import type {
  ArchivedContainerPullRequestRepoStatus,
  ArchivedContainerSummary,
  ArchivedPullRequestMetadata,
  ArchivedPullRequestState,
} from '@canopy/desktop-shared/types';
import type { PrStatusData } from '@canopy/desktop-shared/types/github';
import { getWorktreeBranchDisplayName } from '@/lib/worktreeDisplayName';

export function getArchivedContainerDisplayName(
  summary: Pick<
    ArchivedContainerSummary,
    'id' | 'kind' | 'name' | 'label' | 'branchName' | 'worktreeName'
  >,
  getBranchDisplayName: (branchName: string) => string,
): string {
  if (summary.kind !== 'worktree') {
    return summary.name;
  }
  const label =
    summary.label?.trim() ||
    (summary.branchName !== undefined && summary.name !== summary.branchName
      ? summary.name
      : undefined);
  if (label) {
    return label;
  }
  return getWorktreeBranchDisplayName({
    rawBranch: summary.branchName ?? summary.name,
    worktreeName: summary.worktreeName ?? summary.id,
    hasMultipleBranches: false,
    getBranchDisplayName,
  });
}

export interface ArchivedGitChangesBadgeInfo {
  fileCount: number;
  insertions: number;
  deletions: number;
}

export function getArchivedGitChangesBadge(
  summary: ArchivedContainerSummary,
): ArchivedGitChangesBadgeInfo | null {
  if (summary.version !== 2) {
    return null;
  }
  const gitChanges = summary.gitChanges;
  if (gitChanges.status !== 'complete' || gitChanges.fileCount === 0) {
    return null;
  }
  return {
    fileCount: gitChanges.fileCount,
    insertions: gitChanges.insertions,
    deletions: gitChanges.deletions,
  };
}

export function getArchivedGitChangesTooltip(
  badge: ArchivedGitChangesBadgeInfo,
): string {
  const files = `${badge.fileCount} changed file${
    badge.fileCount === 1 ? '' : 's'
  }`;
  return badge.insertions === 0 && badge.deletions === 0
    ? `${files}\nSome changes do not affect line totals.`
    : files;
}

export interface ArchivedPullRequestAssociation {
  repoId: string;
  repoName: string;
  pullRequest: ArchivedPullRequestMetadata;
}

const PULL_REQUEST_STATE_LABELS: Record<ArchivedPullRequestState, string> = {
  open: 'Open',
  draft: 'Draft',
  closed: 'Closed',
  merged: 'Merged',
};

export function getArchivedPullRequestStateLabel(
  state: ArchivedPullRequestState,
): string {
  return PULL_REQUEST_STATE_LABELS[state];
}

export function getArchivedPullRequestAssociations(
  summary: ArchivedContainerSummary,
): ArchivedPullRequestAssociation[] {
  if (summary.version !== 2 || summary.kind !== 'worktree') {
    return [];
  }
  const associations: ArchivedPullRequestAssociation[] = [];
  for (const repository of summary.pullRequestMetadata.repositories) {
    if (repository.status === 'complete' && repository.pullRequest !== null) {
      associations.push({
        repoId: repository.repoId,
        repoName: repository.repoName,
        pullRequest: repository.pullRequest,
      });
    }
  }
  return associations;
}

export interface ArchivedPullRequestIndicatorInfo {
  tooltip: string;
}

export function getArchivedPullRequestIndicator(
  summary: ArchivedContainerSummary,
): ArchivedPullRequestIndicatorInfo | null {
  const associations = getArchivedPullRequestAssociations(summary);
  if (associations.length === 0) {
    return null;
  }
  if (associations.length === 1) {
    return { tooltip: `PR #${associations[0].pullRequest.number}` };
  }
  return {
    tooltip: associations
      .map(
        ({ repoName, pullRequest }) => `${repoName}: PR #${pullRequest.number}`,
      )
      .join('\n'),
  };
}

export interface ArchivedPullRequestDisplayEntry {
  repoId: string;
  repoName: string;
  live: PrStatusData | null;
  captured: ArchivedPullRequestMetadata | null;
}

export function getArchivedPullRequestDisplayEntries(
  summary: ArchivedContainerSummary,
  liveRepos: readonly ArchivedContainerPullRequestRepoStatus[] = [],
): ArchivedPullRequestDisplayEntry[] {
  const liveByRepoId = new Map(liveRepos.map((repo) => [repo.repoId, repo]));
  const entries: ArchivedPullRequestDisplayEntry[] = [];
  const seen = new Set<string>();
  for (const association of getArchivedPullRequestAssociations(summary)) {
    seen.add(association.repoId);
    entries.push({
      repoId: association.repoId,
      repoName: association.repoName,
      live: liveByRepoId.get(association.repoId)?.status ?? null,
      captured: association.pullRequest,
    });
  }
  for (const repo of liveRepos) {
    if (seen.has(repo.repoId) || repo.status === null) {
      continue;
    }
    entries.push({
      repoId: repo.repoId,
      repoName: repo.repoName,
      live: repo.status,
      captured: null,
    });
  }
  return entries;
}

export function shouldRefreshArchivedPullRequests(
  summary: ArchivedContainerSummary,
): boolean {
  if (summary.version !== 2 || summary.kind !== 'worktree') {
    return false;
  }
  return summary.pullRequestMetadata.repositories.some(
    (repository) =>
      repository.status === 'unavailable' || repository.pullRequest !== null,
  );
}

export function getArchivedPullRequestRowDescription(
  state: ArchivedPullRequestState,
  formattedCapturedAt: string,
): string {
  return `${getArchivedPullRequestStateLabel(state)} — captured when archived on ${formattedCapturedAt}`;
}

import type { ArchivedContainerState } from '@canopy/ui-shared/lib';
export {
  getArchivedContainerStateLabel,
  getArchivedContainerStateDescription,
  type ArchivedContainerState,
} from '@canopy/ui-shared/lib';

export function getArchivedContainerState(
  summary: Pick<ArchivedContainerSummary, 'lockedAt'>,
): ArchivedContainerState {
  return summary.lockedAt !== undefined ? 'archived' : 'deleted';
}

export function getArchivedContainerDiskUsageBytes(
  summary: Pick<ArchivedContainerSummary, 'diskUsage'>,
): number | null {
  return summary.diskUsage?.totalBytes ?? null;
}

export function getArchivedContainerGuaranteedReclaimableBytes(
  summary: Pick<ArchivedContainerSummary, 'diskUsage'>,
): number | null {
  return summary.diskUsage?.filesBytes ?? null;
}

export function isArchivedContainerDiskUsageComplete(
  summary: Pick<ArchivedContainerSummary, 'version' | 'diskUsage'>,
): boolean {
  if (summary.diskUsage === undefined) return false;
  return summary.version === 1 || summary.diskUsage.gitBytesComplete === true;
}
