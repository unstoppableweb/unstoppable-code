export type ChangedFileStatus =
  | 'added'
  | 'modified'
  | 'deleted'
  | 'renamed'
  | 'copied'
  | 'unmerged'
  | 'type-changed'
  | 'untracked'
  | 'unknown';

export interface ChangedFileInfo {
  path: string;
  status: ChangedFileStatus;
  insertions: number;
  deletions: number;
  previousPath?: string;
  repoId?: string;
  repoName?: string;
  binary?: boolean;
}

export interface TurnDiffTreeRef {
  startTree: string;
  endTree: string;
  repoId?: string;
  startHeadCommitSha?: string;
}
