import type { DestructiveRecoveryRecord } from '@canopy/protocol/remote-control/shell/lifecycle-journal';
import type { DestructiveJournalInspection } from './destructive-journal';

export interface W5LifecycleTypes {
  readonly item: unknown;
  readonly singleRepoItem: unknown;
  readonly multiRepoItem: unknown;
  readonly itemsFile: unknown;
  readonly worktree: unknown;
  readonly creationPhase: unknown;
  readonly healthIssue: unknown;
  readonly worktreeIncarnation: unknown;
  readonly chatBadgesSummary: unknown;
  readonly prStatus: unknown;
  readonly discovery: unknown;
  readonly dependentBaseBranchUpdate: unknown;
  readonly compatibilitySymlink: unknown;
  readonly adhocTransitionSource: unknown;
  readonly compositionSourceFields: unknown;
  readonly workspaceRepo: unknown;
  readonly workspaceIndexEntryFields: unknown;
  readonly pendingBranchDeletion: unknown;
  readonly pendingBranchDeletions: unknown;
  readonly worktreeListUpdateExtension: W5HostDecisionKind;
  readonly worktreeListRemovalExtension: W5HostDecisionKind;
  readonly workspaceManifestExtension: W5HostDecisionKind;
  readonly workspaceIndexExtension: W5HostDecisionKind;
  readonly workspaceIndexRemovalExtension: W5HostDecisionKind;
}

export interface W5HostDecisionKind {
  readonly kind: string;
}

export interface WorktreeRecordTarget {
  workspaceId: string;
  worktreeId: string;
}

export type CoreWorktreeIncarnation<
  Worktree extends { createdAt: unknown },
  Key extends keyof Worktree,
> = Pick<Worktree, Key | 'createdAt'>;

export interface CoreWorkspaceAdditionDecision<T extends W5LifecycleTypes> {
  kind: 'workspace.add';
  item: T['item'];
  scope:
    | { kind: 'workspace' }
    | {
        kind: 'sidebar';
        previousItems: T['item'][];
        preserveWorkspaceIds: string[];
      };
}

export interface CoreWorkspaceCreationPublishDecision<
  T extends W5LifecycleTypes,
> {
  kind: 'workspace.create.publish';
  item: T['item'];
}

export interface CoreWorkspaceImportPublishDecision<
  T extends W5LifecycleTypes,
> {
  kind: 'workspace.import.publish';
  workspace: T['multiRepoItem'];
  childWorkspaces: T['singleRepoItem'][];
}

export type CoreWorkspaceCreationDecision<T extends W5LifecycleTypes> =
  | CoreWorkspaceCreationPublishDecision<T>
  | CoreWorkspaceImportPublishDecision<T>;

export interface CoreWorkspaceSidebarWrite<T extends W5LifecycleTypes> {
  items: T['item'][];
  options: {
    preserveEmptyTemporary?: false;
    preserveUnmentionedWorkspaceIds?: true;
    preserveWorkspaceIds?: string[];
    replaceOwnershipWorkspaceIds?: string[];
  };
}

export interface CoreWorktreeCreationReservationDecision<
  T extends W5LifecycleTypes,
> {
  kind: 'worktree.create.reserve';
  worktree: T['worktree'];
  sidebarItemGroupId?: string;
}

export interface WorktreeCreationReservationPreconditions {
  expectedRevision?: number;
}

export interface WorktreeCreationReservationOutcome {
  status: 'reserved' | 'collision';
}

export interface ReservedWorktreeTarget extends WorktreeRecordTarget {
  createdAt: string;
}

export type WorktreeCreationPromoteDecision =
  | {
      kind: 'worktree.create.promote';
      workspaceKind: 'single-repo';
      branchName: string;
      trackedBaseBranch?: string;
    }
  | {
      kind: 'worktree.create.promote';
      workspaceKind: 'multi-repo';
      branchName: string;
      trackedRepoBaseBranches?: Record<string, string>;
    };

export type CoreWorktreeCreationSetupDecision<T extends W5LifecycleTypes> =
  | {
      kind: 'worktree.create.phase';
      phase?: T['creationPhase'];
      recoveryRequired: boolean;
      healthIssue?: T['healthIssue'];
    }
  | { kind: 'worktree.create.branch'; branchName: string }
  | WorktreeCreationPromoteDecision;

export interface WorktreeCreationReservationRemovalDecision {
  kind: 'worktree.create.reservation.remove';
  remainingWorktreeOrder?: readonly string[];
  expectedRemainingWorktreeOrder?: readonly string[];
}

export type WorktreeChatBadgesSource = 'chat_commit' | 'launch_backfill';

export type WorktreeHealthRecordSource = 'health-check' | 'diff-stats';

export interface WorktreeActivityWatermarkDecision {
  kind: 'activity.watermark';
  touchedAt: string;
}

export interface CoreWorktreeChatBadgesDecision<T extends W5LifecycleTypes> {
  kind: 'chatBadges';
  source: WorktreeChatBadgesSource;
  summary: T['chatBadgesSummary'];
}

export type CoreWorktreeGitRowDecision<T extends W5LifecycleTypes> =
  | {
      kind: 'git.branch';
      branchName: string;
      updatesSidebarBranch: boolean;
    }
  | { kind: 'git.pr-status'; status: T['prStatus'] | null }
  | { kind: 'git.split-child-grouping' }
  | {
      kind: 'git.split-original-retarget';
      branchName: string;
      trackedBaseBranch: string;
    };

export interface CoreWorktreeHealthDecision<T extends W5LifecycleTypes> {
  kind: 'health';
  source: WorktreeHealthRecordSource;
  issue: T['healthIssue'] | null;
}

export type CoreWorktreeDiscoveryDecision<T extends W5LifecycleTypes> =
  | { kind: 'discovery.environment'; discovery: T['discovery'] }
  | { kind: 'discovery.branch-prompt'; sent: boolean };

export interface WorktreeGeneratedLabelDecision {
  kind: 'label.generated';
  label: string;
  provisional: boolean;
}

export type WorktreeRecoveryDecision =
  | { kind: 'recovery.promote-pending'; createdAt: string; branchName: string }
  | {
      kind: 'recovery.complete-source-root-repair';
      createdAt: string;
      operationId: string;
    }
  | {
      kind: 'recovery.expose-create-reservation';
      createdAt: string;
      operationId: string;
      worktreePath: string;
    }
  | {
      kind: 'recovery.expose-split-reservation';
      createdAt: string;
      worktreePath: string;
    }
  | {
      kind: 'recovery.record-checkout-repository';
      createdAt: string;
      checkoutPath: string;
      repositoryPath: string;
    };

export type CoreWorktreeRecordRowDecision<T extends W5LifecycleTypes> =
  | CoreWorktreeGitRowDecision<T>
  | CoreWorktreeHealthDecision<T>
  | CoreWorktreeDiscoveryDecision<T>
  | WorktreeGeneratedLabelDecision
  | WorktreeRecoveryDecision;

export type CoreWorktreeRowDecision<T extends W5LifecycleTypes> =
  | WorktreeActivityWatermarkDecision
  | CoreWorktreeChatBadgesDecision<T>
  | CoreWorktreeRecordRowDecision<T>;

export interface WorktreeAutoDeleteBaselineDecision {
  kind: 'activity.auto-delete-baseline';
  touchedAt: string;
}

export interface WorktreeMergedBaseRetargetDecision {
  kind: 'git.merged-base-retarget';
  repoIds: Array<string | null>;
  mergedBranchName: string;
  mergedIntoBranchName: string;
  mergedWorktreeId?: string;
}

export interface CoreWorktreeChatBadgesBackfillDecision<
  T extends W5LifecycleTypes,
> {
  kind: 'chatBadges.backfill';
  summaries: Array<{ worktreeId: string; summary: T['chatBadgesSummary'] }>;
}

export type CoreWorktreeListDecision<T extends W5LifecycleTypes> =
  | WorktreeAutoDeleteBaselineDecision
  | WorktreeMergedBaseRetargetDecision
  | CoreWorktreeChatBadgesBackfillDecision<T>;

export interface WorktreeDecisionContext {
  now: Date;
}

export type WorktreeRecordStatus = 'recorded' | 'unchanged' | 'not-found';

export interface CoreWorktreeRecordOutcome<T extends W5LifecycleTypes> {
  status: WorktreeRecordStatus;
  worktree: T['worktree'] | null;
}

export interface CoreWorktreeActivityRecordOutcome<T extends W5LifecycleTypes> {
  worktrees: T['worktree'][];
  changed: boolean;
}

export interface WorktreeChatBadgesRecordOutcome {
  status: 'recorded' | 'unchanged' | 'not-found';
}

export interface WorktreeChatBadgesBackfillOutcome {
  recordedWorktreeIds: string[];
}

export interface CoreWorktreeBaseRetargetOutcome<T extends W5LifecycleTypes> {
  status: 'recorded' | 'unchanged';
  updates: T['dependentBaseBranchUpdate'][];
}

export type CoreWorktreeRowDecisionOutcome<T extends W5LifecycleTypes> =
  | CoreWorktreeActivityRecordOutcome<T>
  | WorktreeChatBadgesRecordOutcome
  | CoreWorktreeRecordOutcome<T>;

export type CoreWorktreeListDecisionOutcome<T extends W5LifecycleTypes> =
  | CoreWorktreeActivityRecordOutcome<T>
  | CoreWorktreeBaseRetargetOutcome<T>
  | WorktreeChatBadgesBackfillOutcome;

export type W5RecordReadAuthority = 'ok' | 'absent' | 'partial' | 'unreadable';

export interface CoreWorktreeListPreconditions<T extends W5LifecycleTypes> {
  requireAuthoritativeRead?: boolean;
  requireExistingList?: boolean;
  restoreWorktrees?: readonly T['worktreeIncarnation'][];
}

export interface WorktreeListRemovalPreconditions {
  requireAuthoritativeRead?: boolean;
  requireExistingList?: boolean;
}

export interface CoreCompositionJoinRecordDecision<T extends W5LifecycleTypes> {
  kind: 'composition.join.record';
  worktreeId: string;
  displayName: string;
  sourceWorktree: T['worktree'];
  consumedWorktrees?: readonly T['worktree'][];
  repoIdRewrites: Record<string, string>;
  compatibilitySymlinks: T['compatibilitySymlink'][];
  transition: T['adhocTransitionSource'];
  joinedTrackedBranches?: Record<string, string>;
}

export interface CoreCompositionJoinUndoDecision<T extends W5LifecycleTypes> {
  kind: 'composition.join.undo';
  worktree: T['worktreeIncarnation'];
  before: T['worktree'];
  written: T['worktree'];
}

export interface CoreCompositionSourceRecordDecision<
  T extends W5LifecycleTypes,
> {
  kind: 'composition.source.record';
  worktree: T['worktreeIncarnation'];
  trackedBranches?: Record<string, string>;
  compatibilitySymlinks: T['compatibilitySymlink'][];
  transition: T['adhocTransitionSource'];
}

export interface CoreCompositionSourceUndoDecision<T extends W5LifecycleTypes> {
  kind: 'composition.source.undo';
  worktree: T['worktreeIncarnation'];
  before: T['compositionSourceFields'];
  written: T['compositionSourceFields'];
}

export interface CoreCompositionRowsRestoreDecision<
  T extends W5LifecycleTypes,
> {
  kind: 'composition.rows.restore';
  rows: readonly T['worktree'][];
  order?: readonly string[];
}

export interface CoreTemporaryCompositionCreateDecision<
  T extends W5LifecycleTypes,
> {
  kind: 'composition.temporary.create';
  manifest: CoreTemporaryCompositionManifestDecision<T>;
}

export type CoreWorktreeListUpdateDecision<T extends W5LifecycleTypes> =
  | CoreCompositionJoinRecordDecision<T>
  | CoreCompositionJoinUndoDecision<T>
  | CoreCompositionSourceRecordDecision<T>
  | CoreCompositionSourceUndoDecision<T>
  | CoreCompositionRowsRestoreDecision<T>
  | CoreTemporaryCompositionCreateDecision<T>
  | T['worktreeListUpdateExtension'];

export interface CoreCompositionRowRemoveDecision<T extends W5LifecycleTypes> {
  kind: 'composition.row.remove';
  worktree: T['worktreeIncarnation'];
}

export type CoreWorktreeListRemovalDecision<T extends W5LifecycleTypes> =
  | CoreCompositionRowRemoveDecision<T>
  | T['worktreeListRemovalExtension'];

export interface CoreCompositionRepositoriesUndoDecision<
  T extends W5LifecycleTypes,
> {
  kind: 'composition.repositories.undo';
  repositories: readonly T['workspaceRepo'][];
}

export interface CoreTemporaryCompositionManifestDecision<
  T extends W5LifecycleTypes,
> {
  kind: 'composition.temporary.manifest';
  repos: T['workspaceRepo'][];
  temporarySourceWorkspaceIds?: string[];
  temporaryRepoIdentityKeys?: string[];
}

export interface CompositionPromotionDecision {
  kind: 'composition.promote';
  sourceRepoPath: string;
  index: CompositionPromotionIndexDecision;
}

export type CoreWorkspaceManifestDecision<T extends W5LifecycleTypes> =
  | CoreCompositionRepositoriesUndoDecision<T>
  | CoreTemporaryCompositionManifestDecision<T>
  | CompositionPromotionDecision
  | T['workspaceManifestExtension'];

export interface CoreTemporaryCompositionIndexDecision<
  T extends W5LifecycleTypes,
> {
  kind: 'composition.temporary.index';
  entry: T['workspaceIndexEntryFields'];
}

export interface CompositionPromotionIndexDecision {
  kind: 'composition.promote.index';
  workspaceId: string;
  name: string;
}

export type CoreWorkspaceIndexDecision<T extends W5LifecycleTypes> =
  | CoreTemporaryCompositionIndexDecision<T>
  | CompositionPromotionIndexDecision
  | T['workspaceIndexExtension'];

export interface CompositionDestinationCleanupDecision {
  kind: 'composition.destination.cleanup';
}

export type CoreWorkspaceIndexRemovalDecision<T extends W5LifecycleTypes> =
  | CompositionDestinationCleanupDecision
  | T['workspaceIndexRemovalExtension'];

export interface CoreWorktreeListUpdateOutcome<T extends W5LifecycleTypes> {
  worktrees: T['worktree'][];
}

export interface CoreCompositionJoinRecorded<T extends W5LifecycleTypes> {
  before?: T['worktree'];
  written: T['worktree'];
}

export interface CoreCompositionJoinRecordOutcome<
  T extends W5LifecycleTypes,
> extends CoreWorktreeListUpdateOutcome<T> {
  recorded?: CoreCompositionJoinRecorded<T>;
}

export interface CoreCompositionSourceRecorded<T extends W5LifecycleTypes> {
  before: T['compositionSourceFields'];
  written: T['compositionSourceFields'];
}

export interface CoreCompositionSourceRecordOutcome<
  T extends W5LifecycleTypes,
> extends CoreWorktreeListUpdateOutcome<T> {
  recorded?: CoreCompositionSourceRecorded<T>;
}

export interface CoreWorktreeListRemovalOutcome<T extends W5LifecycleTypes> {
  rows: T['worktree'][];
  order: string[];
}

export interface CoreArchiveRestoreRecordDecision<T extends W5LifecycleTypes> {
  kind: 'archive.container.restore.record';
  worktree: T['worktree'];
}

export interface CoreArchiveRestoreRemovalDecision<T extends W5LifecycleTypes> {
  kind: 'archive.container.restore.remove';
  worktree: T['worktreeIncarnation'];
}

export interface CoreArchiveRestoreRecordDecided<T extends W5LifecycleTypes> {
  status: 'recorded' | 'already-recorded' | 'identity-changed';
  worktree: T['worktree'];
}

export interface CoreArchiveRestoreRecordOutcome<T extends W5LifecycleTypes> {
  decided?: CoreArchiveRestoreRecordDecided<T>;
  worktrees: T['worktree'][];
}

export interface ArchiveRestoreRemovalOutcome {
  status: 'removed' | 'not-found';
}

export type CoreArchiveJournalDecision<T extends W5LifecycleTypes> =
  | {
      kind: 'worktree.archive.journal.record';
      workspaceKind: 'single-repo';
      pendingBranchDeletion: T['pendingBranchDeletion'];
    }
  | {
      kind: 'worktree.archive.journal.record';
      workspaceKind: 'multi-repo';
      pendingBranchDeletions: T['pendingBranchDeletions'];
    }
  | {
      kind: 'worktree.archive.journal.clear';
      workspaceKind: 'single-repo' | 'multi-repo';
    };

export interface ArchivedWorktreeRowRemovalDecision {
  kind: 'worktree.archive.row.remove';
  remainingWorktreeOrder?: readonly string[];
  expectedRemainingWorktreeOrder?: readonly string[];
}

export interface ArchiveCleanupTombstoneDecision {
  kind: 'worktree.archive.cleanup.tombstone';
  createdAt: string;
}

export interface W5LifecycleDecisionPort<T extends W5LifecycleTypes> {
  applyWorkspaceAdditionDecision(
    decision: CoreWorkspaceAdditionDecision<T>,
  ): Promise<T['itemsFile']>;
  applyWorkspaceCreationDecision(
    decision: CoreWorkspaceCreationDecision<T>,
    beforeEffects: () => void,
  ): Promise<void>;
  applyWorktreeCreationReservation(
    workspaceId: string,
    decision: CoreWorktreeCreationReservationDecision<T>,
    preconditions: WorktreeCreationReservationPreconditions,
  ): Promise<WorktreeCreationReservationOutcome>;
  applyReservedWorktreeRecord(
    target: ReservedWorktreeTarget,
    decision: CoreWorktreeCreationSetupDecision<T>,
  ): Promise<boolean>;
  applyWorktreeSetupRecord(
    target: WorktreeRecordTarget,
    decision: WorktreeCreationPromoteDecision,
  ): Promise<boolean>;
  applyReservedWorktreeRemoval(
    target: ReservedWorktreeTarget,
    decision: WorktreeCreationReservationRemovalDecision,
  ): Promise<boolean>;
  applyWorktreeRowDecision(
    target: WorktreeRecordTarget,
    decision: CoreWorktreeRowDecision<T>,
  ): Promise<CoreWorktreeRowDecisionOutcome<T>>;
  applyWorktreeListDecision(
    workspaceId: string,
    decision: CoreWorktreeListDecision<T>,
  ): Promise<CoreWorktreeListDecisionOutcome<T>>;
  applyWorktreeListUpdate(
    workspaceId: string,
    decision: CoreWorktreeListUpdateDecision<T>,
    preconditions: CoreWorktreeListPreconditions<T>,
  ): Promise<CoreWorktreeListUpdateOutcome<T>>;
  applyWorktreeListRemoval(
    workspaceId: string,
    decision: CoreWorktreeListRemovalDecision<T>,
    preconditions: WorktreeListRemovalPreconditions,
  ): Promise<CoreWorktreeListRemovalOutcome<T>>;
  applyWorkspaceManifestDecision(
    workspaceId: string,
    decision: CoreWorkspaceManifestDecision<T>,
  ): Promise<void>;
  applyWorkspaceIndexDecision(
    decision: CoreWorkspaceIndexDecision<T>,
  ): Promise<void>;
  applyWorkspaceIndexRemoval(
    workspaceId: string,
    decision: CoreWorkspaceIndexRemovalDecision<T>,
  ): Promise<boolean>;
  applyArchiveRestoreRecordDecision(
    workspaceId: string,
    decision: CoreArchiveRestoreRecordDecision<T>,
  ): Promise<CoreArchiveRestoreRecordOutcome<T>>;
  applyArchiveRestoreRemovalDecision(
    workspaceId: string,
    decision: CoreArchiveRestoreRemovalDecision<T>,
  ): Promise<ArchiveRestoreRemovalOutcome>;
  applyArchiveJournalRecord(
    target: WorktreeRecordTarget,
    decision: CoreArchiveJournalDecision<T>,
  ): Promise<boolean>;
  applyArchivedWorktreeRowRemoval(
    target: WorktreeRecordTarget,
    decision: ArchivedWorktreeRowRemovalDecision,
  ): Promise<boolean>;
  applyArchiveCleanupTombstone(
    target: WorktreeRecordTarget,
    decision: ArchiveCleanupTombstoneDecision,
  ): Promise<void>;
}

export interface W5LifecycleJournalPort {
  readSlot(
    workspaceId: string,
    worktreeId?: string,
  ): Promise<DestructiveRecoveryRecord | null>;
  save(record: DestructiveRecoveryRecord): Promise<void>;
  inspect(): Promise<DestructiveJournalInspection>;
  retireSuperseded(
    target: WorktreeRecordTarget,
    operationId: string,
  ): Promise<void>;
}
