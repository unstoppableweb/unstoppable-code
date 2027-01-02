import type { WorktreeStatsRequestSource } from './workspaces';

export type GitExecutableSource =
  | 'cache'
  | 'auto-detected'
  | 'browse'
  | 'user-selected'
  | 'login-path'
  | 'system'
  | 'winget-install'
  | 'not-found';

export type GitInstallProgressPhase =
  | 'starting'
  | 'running'
  | 'verifying'
  | 'success'
  | 'failure';

export interface GitExecutableStatus {
  platform: NodeJS.Platform;
  required: boolean;
  ready: boolean;
  path: string | null;
  version: string | null;
  source: GitExecutableSource;
  wingetAvailable: boolean;
  checkedAt: string;
  error?: string;
}

export interface GitExecutableInstallProgress {
  phase: GitInstallProgressPhase;
  message: string;
  output?: string;
  path?: string;
  version?: string;
  error?: string;
}

export interface MergeWorkspaceScriptsRequest {
  workspaceId: string;
  commands: Record<string, string>;
}

export interface DiffStats {
  insertions: number;
  deletions: number;
}

export interface DiffStatsRequest {
  projectId: string;
  worktreeId: string;
}

export type GitRequestSource =
  | WorktreeStatsRequestSource
  | 'branch-watcher'
  | 'activity-changed-files'
  | 'default-branch-revalidation'
  | 'turn-diff-capture'
  | 'worktree-health';

export interface DiffStatsBatchRequest {
  worktrees: Array<{
    projectId: string;
    worktreeId: string;
    mode?: 'full' | 'diff_only';
  }>;
  skipFetch?: boolean;
  source?: WorktreeStatsRequestSource;
}

export interface BranchEntry {
  name: string;
  isRemote: boolean;
  isCurrent: boolean;
  isUsedByWorktree: boolean;
  hasLocalRef: boolean;
  hasRemoteRef: boolean;
}
