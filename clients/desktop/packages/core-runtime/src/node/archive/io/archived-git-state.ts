export interface ArchivedContainerDiskUsage {
  filesBytes: number;
  gitBytes: number;
  gitBytesComplete?: boolean;
  totalBytes: number;
  computedAt: string;
}

export interface ArchivedGitState {
  version: 1 | 2;
  diffFormatVersion: 1;
  repositories: ArchivedGitRepositoryState[];
}

export interface ArchivedGitRepositoryState {
  repoId: string;
  repoName: string;
  relativePath: string;
  referenceRepoPath: string;
  branchName?: string;
  comparisonBaseBranch?: string;
  baseBranchCommit?: string;
  comparisonBaseCommit: string;
  headCommit: string;
  indexSnapshotCommit: string;
  worktreeSnapshotCommit: string;
  snapshotRef: string;
  attributePolicy?: ArchivedGitAttributePolicy;
}

export type ArchivedGitAttributePolicy = 'ignore-in-tree-attributes';

export interface ArchivedGitRepoChangesSummary {
  repoId: string;
  repoName: string;
  fileCount: number;
  insertions: number;
  deletions: number;
}

export type ArchivedGitChangesSummary =
  | {
      status: 'complete';
      capturedAt: string;
      fileCount: number;
      insertions: number;
      deletions: number;
      repositories: ArchivedGitRepoChangesSummary[];
    }
  | {
      status: 'unavailable';
      capturedAt: string;
    };

export type ArchivedPullRequestState = 'open' | 'draft' | 'closed' | 'merged';

export interface ArchivedPullRequestMetadata {
  number: number;
  url: string;
  title: string;
  state: ArchivedPullRequestState;
  baseRefName?: string;
  updatedAt: string;
}

export type ArchivedPullRequestRepositoryCapture =
  | {
      repoId: string;
      repoName: string;
      status: 'complete';
      pullRequest: ArchivedPullRequestMetadata | null;
    }
  | {
      repoId: string;
      repoName: string;
      status: 'unavailable';
    };

export interface ArchivedPullRequestCapture {
  capturedAt: string;
  repositories: ArchivedPullRequestRepositoryCapture[];
}

export function archivedGitStateVersion(
  repositories: readonly Pick<ArchivedGitRepositoryState, 'attributePolicy'>[],
): ArchivedGitState['version'] {
  return repositories.some(
    (repository) => repository.attributePolicy !== undefined,
  )
    ? 2
    : 1;
}
