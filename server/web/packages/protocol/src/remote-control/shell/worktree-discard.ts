import type {
  WorktreeRecoveryDescription,
  WorktreeRecoveryRequest,
} from './worktree-recovery';

export type WorktreeDiscardCause =
  | 'stranded-removal-journal'
  | 'pending-checkout-quarantine'
  | 'source-gone'
  | 'interrupted-discard'
  | 'archive-recovery-unverified';

export type WorktreeDiscardRefusal =
  | 'not-found'
  | 'read-only-scope'
  | 'forbidden'
  | 'list-unreadable'
  | 'configuration-unreadable'
  | 'unsupported-workspace'
  | 'project-deletion-pending'
  | 'other-incarnation'
  | 'no-broken-removal'
  | 'retry-available'
  | 'source-unverified'
  | 'evidence-mismatch'
  | 'evidence-unreadable'
  | 'unverifiable-target'
  | 'retained-archive'
  | 'busy';

export type WorktreeDiscardRetry =
  | 'remove-worktree'
  | 'delete-project'
  | 'finish-archive-cleanup';

export type WorktreeDiscardSourceState =
  | 'gone-absent'
  | 'gone-not-a-repository'
  | 'available'
  | 'unverified';

export interface WorktreeDiscardSource {
  repoId: string;
  path: string;
  state: WorktreeDiscardSourceState;
}

export type WorktreeDiscardTargetKind =
  | 'live-checkout'
  | 'git-quarantine'
  | 'files-only-recovery'
  | 'recreated-checkout-path'
  | 'retained-archive';

export interface WorktreeDiscardTargetRepository {
  repoId: string;
  relativePath: string;
  uncommittedChanges?: boolean | 'unknown';
}

export interface WorktreeDiscardTarget {
  kind: WorktreeDiscardTargetKind;
  path: string;
  identity: string;
  identityVerified: boolean;
  reason: WorktreeDiscardCause;
  repositories?: WorktreeDiscardTargetRepository[];
}

export type WorktreeDiscardDeletedData =
  | 'chats'
  | 'plans'
  | 'attachments'
  | 'cost-history'
  | 'retained-payload-copy';

export interface WorktreeDiscardDescription {
  version: 1;
  recovery?: WorktreeRecoveryDescription;
  workspaceId: string;
  worktreeId: string;
  createdAt: string;
  status: 'discardable' | 'refused';
  causes: WorktreeDiscardCause[];
  refusal?: { reason: WorktreeDiscardRefusal; retry?: WorktreeDiscardRetry };
  sources: WorktreeDiscardSource[];
  targets: WorktreeDiscardTarget[];
  alsoDeleted: WorktreeDiscardDeletedData[];
  preserved: ('source-working-files' | 'branches')[];
  mayRemain: { kind: 'git-registration' | 'git-ref'; repoId: string }[];
  verifyAtDiscard?: 'quarantine-against-snapshots';
  confirmation: string;
}

export interface WorktreeDiscardGitCleanup {
  repoId: string;
  status: 'cleaned' | 'skipped' | 'failed';
}

export type WorktreeDiscardResult =
  | {
      status: 'discarded';
      removed: WorktreeDiscardTargetKind[];
      gitCleanup: WorktreeDiscardGitCleanup[];
      warnings: string[];
      removedTemporaryWorkspaceId?: string;
    }
  | {
      status: 'refused';
      reason: WorktreeDiscardRefusal | 'changed';
      description: WorktreeDiscardDescription;
    };

export interface WorktreeArchiveTypedRefusal {
  reason: string;
  message: string;
  discard: WorktreeDiscardDescription;
  recovery?: WorktreeRecoveryDescription;
}

export type WorktreeArchiveResult = void | {
  status?: never;
  success: boolean;
  warnings: string[];
  refusal?: WorktreeArchiveTypedRefusal;
};

export interface RemoteControlWorktreeDiscardDescribePayload {
  recovery?: WorktreeRecoveryRequest;
  workspaceId: string;
  worktreeId: string;
  retainedArchives?: boolean;
}

export interface RemoteControlWorktreeDiscardPayload {
  workspaceId: string;
  worktreeId: string;
  confirmation: string;
  retainedArchives?: boolean;
}

export type WorktreeRemovalOutcome =
  | {
      status: 'completed';
      warnings: string[];
      removedTemporaryWorkspaceId?: string;
    }
  | { status: 'refused'; refusal: WorktreeArchiveTypedRefusal }
  | { status: 'transport-failed' }
  | { status: 'unconfirmed' };
