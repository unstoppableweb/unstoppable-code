import type { AutoDeleteAttention } from '../remote-control/shell/auto-delete-attention';

export type WorkEntryAutoDeleteMode = 'delete' | 'archive';
export type WorkEntryAutoDeleteTargetKind = 'worktree' | 'work-entry';
export type WorkEntryAutoDeleteTeardown = 'error' | 'force';
export type WorkEntryAutoDeleteUnmergedBranch = 'ask' | 'error' | 'force';
export type WorkEntryAutoDeleteBranchOption =
  | WorkEntryAutoDeleteUnmergedBranch
  | 'keep';
export type WorkEntryAutoDeleteState = 'armed' | 'awaiting-branch-confirmation';
export type WorkEntryAutoDeleteBranchAnswer =
  | 'delete-branch'
  | 'keep-branch'
  | 'disarm';

export const DEFAULT_WORK_ENTRY_AUTO_DELETE_TEARDOWN: WorkEntryAutoDeleteTeardown =
  'error';
export const DEFAULT_WORK_ENTRY_AUTO_DELETE_UNMERGED_BRANCH: WorkEntryAutoDeleteUnmergedBranch =
  'ask';
export const WORK_ENTRY_AUTO_DELETE_SETTLE_MS = 15_000;

export interface WorkEntryAutoDeleteArm {
  readonly targetId: string;
  readonly targetKind: WorkEntryAutoDeleteTargetKind;
  readonly mode: WorkEntryAutoDeleteMode;
  readonly teardown: WorkEntryAutoDeleteTeardown;
  readonly unmergedLocalBranchDelete: WorkEntryAutoDeleteUnmergedBranch;
  readonly state: WorkEntryAutoDeleteState;
  readonly armedAt: string;
  readonly armedBy?: {
    readonly chatId: string;
    readonly projectId?: string;
    readonly worktreeId?: string;
  };
  readonly mergedHead?: string;
  readonly identity: {
    readonly createdAt: string;
    readonly branchName?: string;
    readonly uuid?: string;
  };
  readonly unmergedBranches?: readonly string[];
  readonly forceBranchPins?: readonly {
    repoId: string;
    branchName: string | null;
  }[];
  readonly confirmationId?: string;
  readonly branchConfirmation?: readonly {
    repoId: string;
    branchName: string | null;
  }[];
  readonly branchAnswer?: 'delete-branch' | 'keep-branch';
}

export interface WorkEntryAutoDeleteRowState {
  readonly mode: WorkEntryAutoDeleteMode;
  readonly state: WorkEntryAutoDeleteState;
  readonly armedByChatTitle?: string;
  readonly origin?: 'archive-on-merge';
  readonly waitingFor?: string;
  readonly confirmationId?: string;
  readonly unmergedBranches?: readonly string[];
  readonly removing?: true;
}

export interface WorkEntryAutoDeleteWorkspaceSnapshot {
  readonly workspaceId: string;
  readonly targets: Readonly<Record<string, WorkEntryAutoDeleteRowState>>;
  readonly attention?: readonly AutoDeleteAttention[];
}

export interface WorkEntryAutoDeleteDisarmRequest {
  readonly workspaceId: string;
  readonly targetId: string;
}

export interface WorkEntryAutoDeleteResolveBranchRequest {
  readonly workspaceId: string;
  readonly targetId: string;
  readonly answer: WorkEntryAutoDeleteBranchAnswer;
  readonly confirmationId?: string;
}

export function formatWorkEntryAutoDeleteWaitingFor(
  counts: Readonly<Record<string, number>>,
): string | undefined {
  const parts = Object.entries(counts)
    .filter(([, count]) => count > 0)
    .map(([noun, count]) => `${count} ${count === 1 ? noun : `${noun}s`}`);
  return parts.length > 0 ? parts.join(', ') : undefined;
}
