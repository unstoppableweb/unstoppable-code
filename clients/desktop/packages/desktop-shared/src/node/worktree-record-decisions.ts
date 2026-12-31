import type {
  CoreWorkspaceAdditionDecision,
  CoreWorkspaceCreationDecision,
  CoreWorkspaceCreationPublishDecision,
  CoreWorkspaceImportPublishDecision,
  CoreWorkspaceSidebarWrite,
  CoreWorktreeCreationReservationDecision,
  CoreWorktreeCreationSetupDecision,
  CoreWorktreeIncarnation,
  W5LifecycleTypes,
} from '@canopy/core-runtime/node/w5/lifecycle-ports';
import type {
  AdhocMultiRepoTransitionSource,
  DependentBaseBranchUpdate,
  MultiRepoSidebarItem,
  SidebarItem,
  SidebarItemsFile,
  SingleRepoSidebarItem,
  WorkspaceConfigFile,
  WorkspaceIndexEntry,
  WorkspaceRepoData,
  WorktreeChatBadgesSummary,
  WorktreeCompatibilitySymlink,
  WorktreeCreationIdentity,
  WorktreeData,
  WorktreeDiscovery,
  WorktreeHealthIssue,
  WorktreePrStatus,
} from '../types';

export type {
  ReservedWorktreeTarget,
  WorktreeCreationPromoteDecision,
  WorktreeCreationReservationOutcome,
  WorktreeCreationReservationPreconditions,
  WorktreeCreationReservationRemovalDecision,
  WorktreeRecordTarget,
} from '@canopy/core-runtime/node/w5/lifecycle-ports';

export type WorktreeIncarnation = CoreWorktreeIncarnation<WorktreeData, 'uuid'>;

/** The source row fields a composition join records and its undo restores. */
export type CompositionSourceFields = Pick<
  WorktreeData,
  'trackedRepoBaseBranches' | 'compatibilitySymlinks' | 'adhocTransitionSource'
>;

/**
 * The desktop's W5 lifecycle vocabulary, over its sidebar and worktree types.
 * Desktop main fills the decision extension slots with the kinds of families
 * still declared there (`DesktopW5RecordTypes`).
 */
export interface DesktopW5LifecycleTypes extends W5LifecycleTypes {
  readonly item: SidebarItem;
  readonly singleRepoItem: SingleRepoSidebarItem;
  readonly multiRepoItem: MultiRepoSidebarItem;
  readonly itemsFile: SidebarItemsFile;
  readonly worktree: WorktreeData;
  readonly creationPhase: WorktreeCreationIdentity['phase'];
  readonly healthIssue: WorktreeHealthIssue;
  readonly worktreeIncarnation: WorktreeIncarnation;
  readonly chatBadgesSummary: WorktreeChatBadgesSummary;
  readonly prStatus: WorktreePrStatus;
  readonly discovery: WorktreeDiscovery;
  readonly dependentBaseBranchUpdate: DependentBaseBranchUpdate;
  readonly compatibilitySymlink: WorktreeCompatibilitySymlink;
  readonly adhocTransitionSource: AdhocMultiRepoTransitionSource;
  readonly compositionSourceFields: CompositionSourceFields;
  readonly workspaceRepo: WorkspaceRepoData;
  readonly workspaceIndexEntryFields: Omit<WorkspaceIndexEntry, 'order'>;
  readonly pendingBranchDeletion: NonNullable<
    WorktreeData['pendingArchiveBranchDeletion']
  >;
  readonly pendingBranchDeletions: NonNullable<
    WorktreeData['pendingArchiveBranchDeletions']
  >;
}

/** The desktop's create orchestration vocabulary (CAN-4096 C1). */
export interface DesktopWorkspaceCreateTypes extends DesktopW5LifecycleTypes {
  readonly repos: WorkspaceConfigFile['repos'];
}

export type WorkspaceAdditionDecision =
  CoreWorkspaceAdditionDecision<DesktopW5LifecycleTypes>;
export type WorkspaceCreationPublishDecision =
  CoreWorkspaceCreationPublishDecision<DesktopW5LifecycleTypes>;
export type WorkspaceImportPublishDecision =
  CoreWorkspaceImportPublishDecision<DesktopW5LifecycleTypes>;
export type WorkspaceCreationDecision =
  CoreWorkspaceCreationDecision<DesktopW5LifecycleTypes>;
export type WorkspaceSidebarWrite =
  CoreWorkspaceSidebarWrite<DesktopW5LifecycleTypes>;

export type WorktreeCreationReservationDecision =
  CoreWorktreeCreationReservationDecision<DesktopW5LifecycleTypes>;
export type WorktreeCreationSetupDecision =
  CoreWorktreeCreationSetupDecision<DesktopW5LifecycleTypes>;
