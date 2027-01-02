import type { SourceChangeBindingsDecision } from '@canopy/core-runtime/node/w5/workspace-metadata/source-change-bindings';
import type {
  CoreArchiveJournalDecision,
  CoreArchiveRestoreRecordDecided,
  CoreArchiveRestoreRecordDecision,
  CoreArchiveRestoreRecordOutcome,
  CoreArchiveRestoreRemovalDecision,
  CoreCompositionJoinRecordDecision,
  CoreCompositionJoinRecordOutcome,
  CoreCompositionJoinRecorded,
  CoreCompositionJoinUndoDecision,
  CoreCompositionRepositoriesUndoDecision,
  CoreCompositionRowRemoveDecision,
  CoreCompositionRowsRestoreDecision,
  CoreCompositionSourceRecordDecision,
  CoreCompositionSourceRecordOutcome,
  CoreCompositionSourceRecorded,
  CoreCompositionSourceUndoDecision,
  CoreTemporaryCompositionManifestDecision,
  CoreWorkspaceIndexDecision,
  CoreWorkspaceIndexRemovalDecision,
  CoreWorkspaceManifestDecision,
  CoreWorktreeActivityRecordOutcome,
  CoreWorktreeBaseRetargetOutcome,
  CoreWorktreeChatBadgesBackfillDecision,
  CoreWorktreeChatBadgesDecision,
  CoreWorktreeDiscoveryDecision,
  CoreWorktreeGitRowDecision,
  CoreWorktreeHealthDecision,
  CoreWorktreeListDecision,
  CoreWorktreeListDecisionOutcome,
  CoreWorktreeListPreconditions,
  CoreWorktreeListRemovalDecision,
  CoreWorktreeListRemovalOutcome,
  CoreWorktreeListUpdateDecision,
  CoreWorktreeListUpdateOutcome,
  CoreWorktreeRecordOutcome,
  CoreWorktreeRecordRowDecision,
  CoreWorktreeRowDecision,
  CoreWorktreeRowDecisionOutcome,
  W5RecordReadAuthority,
} from '@canopy/core-runtime/node/w5/lifecycle-ports';
import type {
  DesktopW5LifecycleTypes,
  WorktreeIncarnation,
} from '@canopy/desktop-shared/node/worktree-record-decisions';

import type {
  ChatTabPluginSelections,
  CoworkSidebarItem,
  CoworkWorkspaceSettings,
  SidebarItem,
  WorkspaceConfigFile,
  WorkspaceOwnerBinding,
  WorkspaceDetachedOwner,
  WorkspaceOwnershipTransfer,
  WorktreeData,
  WorktreeHealthIssue,
} from '@canopy/desktop-shared/types';
import type { CloudProjectBinding } from '@canopy/protocol/project-identity';

export type {
  CompositionSourceFields,
  WorktreeRecordTarget,
  WorktreeIncarnation,
  WorkspaceAdditionDecision,
  WorkspaceCreationPublishDecision,
  WorkspaceImportPublishDecision,
  WorkspaceCreationDecision,
  WorkspaceSidebarWrite,
  WorktreeCreationReservationDecision,
  WorktreeCreationReservationPreconditions,
  WorktreeCreationReservationOutcome,
  ReservedWorktreeTarget,
  WorktreeCreationPromoteDecision,
  WorktreeCreationSetupDecision,
  WorktreeCreationReservationRemovalDecision,
} from '@canopy/desktop-shared/node/worktree-record-decisions';
export type {
  ArchiveCleanupTombstoneDecision,
  ArchiveRestoreRemovalOutcome,
  ArchivedWorktreeRowRemovalDecision,
  CompositionDestinationCleanupDecision,
  CompositionPromotionDecision,
  CompositionPromotionIndexDecision,
  W5RecordReadAuthority,
  WorktreeActivityWatermarkDecision,
  WorktreeAutoDeleteBaselineDecision,
  WorktreeChatBadgesBackfillOutcome,
  WorktreeChatBadgesRecordOutcome,
  WorktreeChatBadgesSource,
  WorktreeDecisionContext,
  WorktreeGeneratedLabelDecision,
  WorktreeHealthRecordSource,
  WorktreeListRemovalPreconditions,
  WorktreeMergedBaseRetargetDecision,
  WorktreeRecordStatus,
  WorktreeRecoveryDecision,
} from '@canopy/core-runtime/node/w5/lifecycle-ports';

export interface DesktopW5RecordTypes extends DesktopW5LifecycleTypes {
  readonly worktreeListUpdateExtension:
    | SplitDestinationDecision
    | SourceChangeTargetRecordDecision;
  readonly worktreeListRemovalExtension:
    | SplitDestinationRemovalDecision
    | SourceChangeTargetRemovalDecision;
  readonly workspaceManifestExtension:
    | SourceInitializationDecision
    | WorkspaceConversionManifestDecision
    | SourceChangeBindingsDecision;
  readonly workspaceIndexExtension: WorkspaceConversionIndexDecision;
  readonly workspaceIndexRemovalExtension:
    | SplitCreatedWorkspaceCleanupDecision
    | WorkspaceDeletionIndexRemovalDecision;
}

export type WorktreeChatBadgesDecision =
  CoreWorktreeChatBadgesDecision<DesktopW5RecordTypes>;
export type WorktreeChatBadgesBackfillDecision =
  CoreWorktreeChatBadgesBackfillDecision<DesktopW5RecordTypes>;
export type WorktreeListDecision =
  CoreWorktreeListDecision<DesktopW5RecordTypes>;
export type WorktreeGitRowDecision =
  CoreWorktreeGitRowDecision<DesktopW5RecordTypes>;
export type WorktreeHealthDecision =
  CoreWorktreeHealthDecision<DesktopW5RecordTypes>;
export type WorktreeDiscoveryDecision =
  CoreWorktreeDiscoveryDecision<DesktopW5RecordTypes>;
export type WorktreeRecordRowDecision =
  CoreWorktreeRecordRowDecision<DesktopW5RecordTypes>;
export type WorktreeRowDecision = CoreWorktreeRowDecision<DesktopW5RecordTypes>;
export type WorktreeRecordOutcome =
  CoreWorktreeRecordOutcome<DesktopW5RecordTypes>;
export type WorktreeActivityRecordOutcome =
  CoreWorktreeActivityRecordOutcome<DesktopW5RecordTypes>;
export type WorktreeBaseRetargetOutcome =
  CoreWorktreeBaseRetargetOutcome<DesktopW5RecordTypes>;
export type WorktreeRowDecisionOutcome =
  CoreWorktreeRowDecisionOutcome<DesktopW5RecordTypes>;
export type WorktreeListDecisionOutcome =
  CoreWorktreeListDecisionOutcome<DesktopW5RecordTypes>;

export type WorktreeListPreconditions =
  CoreWorktreeListPreconditions<DesktopW5RecordTypes>;
export type CompositionJoinRecordDecision =
  CoreCompositionJoinRecordDecision<DesktopW5RecordTypes>;
export type CompositionJoinUndoDecision =
  CoreCompositionJoinUndoDecision<DesktopW5RecordTypes>;
export type CompositionSourceRecordDecision =
  CoreCompositionSourceRecordDecision<DesktopW5RecordTypes>;
export type CompositionSourceUndoDecision =
  CoreCompositionSourceUndoDecision<DesktopW5RecordTypes>;
export type CompositionRowsRestoreDecision =
  CoreCompositionRowsRestoreDecision<DesktopW5RecordTypes>;
export type WorktreeListUpdateDecision =
  CoreWorktreeListUpdateDecision<DesktopW5RecordTypes>;
export type CompositionRowRemoveDecision =
  CoreCompositionRowRemoveDecision<DesktopW5RecordTypes>;
export type WorktreeListRemovalDecision =
  CoreWorktreeListRemovalDecision<DesktopW5RecordTypes>;
export type CompositionRepositoriesUndoDecision =
  CoreCompositionRepositoriesUndoDecision<DesktopW5RecordTypes>;
export type TemporaryCompositionManifestDecision =
  CoreTemporaryCompositionManifestDecision<DesktopW5RecordTypes>;
export type WorkspaceManifestDecision =
  CoreWorkspaceManifestDecision<DesktopW5RecordTypes>;
export type WorkspaceIndexDecision =
  CoreWorkspaceIndexDecision<DesktopW5RecordTypes>;
export type WorkspaceIndexRemovalDecision =
  CoreWorkspaceIndexRemovalDecision<DesktopW5RecordTypes>;
export type WorktreeListUpdateOutcome =
  CoreWorktreeListUpdateOutcome<DesktopW5RecordTypes>;
export type CompositionJoinRecorded =
  CoreCompositionJoinRecorded<DesktopW5RecordTypes>;
export type CompositionJoinRecordOutcome =
  CoreCompositionJoinRecordOutcome<DesktopW5RecordTypes>;
export type CompositionSourceRecorded =
  CoreCompositionSourceRecorded<DesktopW5RecordTypes>;
export type CompositionSourceRecordOutcome =
  CoreCompositionSourceRecordOutcome<DesktopW5RecordTypes>;
export type WorktreeListRemovalOutcome =
  CoreWorktreeListRemovalOutcome<DesktopW5RecordTypes>;

export interface W5ManifestRead {
  authority: 'ok' | 'absent';
  ownerMalformed: boolean;
  memoryMalformed: boolean;
}

export type WorkspaceOwnershipRecordStatus =
  | 'written'
  | 'declined'
  | 'absent'
  | 'unreadable';

export interface WorkspaceOwnershipSnapshot {
  detachedOwner?: WorkspaceDetachedOwner;
  authority: 'ok';
  type: WorkspaceConfigFile['type'];
  owner?: WorkspaceOwnerBinding;
  ownershipTransfer?: WorkspaceOwnershipTransfer;
}

export interface WorkspaceOwnerDecision {
  kind: 'ownership.owner';
  detachedOwner?: WorkspaceDetachedOwner;
  owner?: WorkspaceOwnerBinding;
  ownershipTransfer?: WorkspaceOwnershipTransfer;
}

export type WorkspaceOwnerCompare = (
  current: WorkspaceOwnershipSnapshot,
) => WorkspaceOwnerDecision | null;

export type OrganizationOwnerBinding = Extract<
  WorkspaceOwnerBinding,
  { type: 'organization' }
>;

export interface OrganizationOwnerRefreshDecision {
  kind: 'ownership.organization.refresh';
  owner: OrganizationOwnerBinding;
}

export interface OrganizationOwnerRefreshOutcome {
  status: WorkspaceOwnershipRecordStatus;
  held?: OrganizationOwnerBinding;
}

export interface PersonalCatalogIdDecision {
  kind: 'ownership.personal-catalog-id';
}

export interface WorkspaceCloudBindingSnapshot {
  type: WorkspaceConfigFile['type'];
  owner: WorkspaceOwnerBinding | undefined;
  personalCatalogId: string | undefined;
  temporary: boolean;
  cloudBinding: CloudProjectBinding | undefined;
  suppressedRepoIds: readonly string[];
}

export type WorkspaceCloudBindingCompare = (
  current: WorkspaceCloudBindingSnapshot,
) => {
  cloudBinding: CloudProjectBinding | undefined;
  suppressedRepoIds?: readonly string[];
} | null;

export interface OrganizationHookBindingsDecision {
  kind: 'ownership.hook-bindings';
  repoId?: string;
  sourceHooks: WorkspaceConfigFile['hooks'];
  localHooks: WorkspaceConfigFile['hooks'];
  owner: WorkspaceOwnerBinding | undefined;
}

export interface OrganizationHookBindingsOutcome {
  hooks: WorkspaceConfigFile['hooks'];
  owner: WorkspaceOwnerBinding | undefined;
}

export interface HookExecutionContextsRebindDecision {
  kind: 'ownership.hook-contexts.rebind';
  previousContext: string;
  nextContext: string;
}

export interface AdoptedWorkspaceReleaseDecision {
  kind: 'ownership.adoption.release';
  instanceId: string;
  index: AdoptedWorkspaceIndexReleaseDecision;
}

export interface AdoptedWorkspaceIndexReleaseDecision {
  kind: 'ownership.adoption.release.index';
  workspaceId: string;
}

export type AdoptedWorkspaceReleaseCheck =
  | 'absent'
  | 'owner-unreadable'
  | 'bound-elsewhere'
  | 'bound';

export interface OrganizationPrivateMemoryDecision {
  kind: 'ownership.private-memory';
  organizationId: string;
  projectId: string;
  privateMemory: boolean;
}

export type OrganizationPrivateMemoryStatus =
  | 'recorded'
  | 'unchanged'
  | 'refused';

export type WorkspaceOwnershipDecision =
  | OrganizationHookBindingsDecision
  | HookExecutionContextsRebindDecision
  | OrganizationPrivateMemoryDecision;

export type WorkspaceOwnershipDecisionOutcome =
  | OrganizationHookBindingsOutcome
  | string[]
  | OrganizationPrivateMemoryStatus;

export interface CoworkMigrationDecision {
  kind: 'cowork.migration';
  candidateId: string;
  name: string;
  color?: string;
  cowork?: CoworkWorkspaceSettings;
}

export interface CoworkMigrationOutcome {
  id: string;
  created: boolean;
}

export interface CoworkDefaultNameDecision {
  kind: 'cowork.default-name';
  workspaceId: string;
  name: string;
  onlyWhenNamed: readonly string[];
}

export interface CoworkDefaultNameOutcome {
  authority: W5RecordReadAuthority;
  renamed: boolean;
}

export type CoworkIndexDecision =
  | CoworkMigrationDecision
  | CoworkDefaultNameDecision;

export type CoworkIndexDecisionOutcome =
  | CoworkMigrationOutcome
  | CoworkDefaultNameOutcome;

export interface CoworkMigrationManifestDecision {
  kind: 'cowork.migration.manifest';
  cowork?: CoworkWorkspaceSettings;
}

export interface CoworkCreationAllocationDecision {
  kind: 'cowork.create.allocate';
  name: string;
  createdAt: string;
  externalPath?: string;
  installedFromTemplateExternalId?: string;
  owner?: WorkspaceOwnerBinding;
  pendingIds: readonly string[];
}

export interface CoworkCreationDecision {
  kind: 'cowork.create';
  item: CoworkSidebarItem;
}

export interface CoworkCreationManifestDecision {
  kind: 'cowork.create.manifest';
  item: CoworkSidebarItem;
}

export interface CoworkStageDecision {
  kind: 'cowork.stage';
  item: CoworkSidebarItem;
  owner: WorkspaceOwnerBinding;
}

export interface CoworkPublishDecision {
  kind: 'cowork.publish';
  workspaceId: string;
  name: string;
  owner: WorkspaceOwnerBinding;
}

export interface CoworkPublishOutcome {
  item: CoworkSidebarItem;
  changed: boolean;
}

export type CoworkMetadataDecision =
  | {
      kind: 'cowork.metadata.import';
      workspaceId: string;
      name?: string;
      color?: string;
      cowork?: CoworkWorkspaceSettings;
      defaultPluginSelections?: ChatTabPluginSelections;
    }
  | {
      kind: 'cowork.metadata.install';
      workspaceId: string;
      externalId: string;
      contentHash: string;
    }
  | {
      kind: 'cowork.metadata.blueprint';
      workspaceId: string;
      externalId: string;
    };

export interface CoworkDiscardDecision {
  kind: 'cowork.discard';
  workspaceId: string;
  projectId: string;
}

export type CoworkDiscardStatus =
  | 'removed'
  | 'index-unavailable'
  | 'published'
  | 'kept';

export interface CoworkDiscardManifestRead {
  authority: W5RecordReadAuthority;
  ownerMalformed: boolean;
  type: WorkspaceConfigFile['type'];
  owner?: WorkspaceOwnerBinding;
}

export interface WorktreeBranchRenameDecision {
  kind: 'worktree.branch.rename';
  branchName: string;
  updatesSidebarBranch: boolean;
}

export type ArchiveRestoreRecordDecision =
  CoreArchiveRestoreRecordDecision<DesktopW5RecordTypes>;
export type ArchiveRestoreRemovalDecision =
  CoreArchiveRestoreRemovalDecision<DesktopW5RecordTypes>;
export type ArchiveRestoreRecordDecided =
  CoreArchiveRestoreRecordDecided<DesktopW5RecordTypes>;
export type ArchiveRestoreRecordOutcome =
  CoreArchiveRestoreRecordOutcome<DesktopW5RecordTypes>;

export type SplitDestinationRow = Pick<
  WorktreeData,
  | 'uuid'
  | 'displayName'
  | 'createdAt'
  | 'branchName'
  | 'label'
  | 'status'
  | 'trackedBaseBranch'
  | 'setupPhase'
  | 'splitRecoveryRequired'
  | 'hidden'
>;

export type SplitDestinationDecision =
  | { kind: 'split.destination.reserve'; worktree: SplitDestinationRow }
  | {
      kind: 'split.destination.recovery';
      worktree: WorktreeIncarnation;
      fallbackWorktree: SplitDestinationRow;
      healthIssue: WorktreeHealthIssue;
    }
  | {
      kind: 'split.destination.promote';
      worktree: WorktreeIncarnation;
      branchName: string;
    }
  | { kind: 'split.destination.archive'; worktree: SplitDestinationRow };

export interface SplitDestinationRemovalDecision {
  kind: 'split.destination.remove';
  worktree: WorktreeIncarnation;
}

export interface SplitCreatedWorkspaceCleanupDecision {
  kind: 'split.created-workspace.cleanup';
}

export interface SourceInitializationDecision {
  kind: 'workspace.source.initialize';
  repositories: WorkspaceConfigFile['repos'];
  sourceRepoPath: string;
}

export interface WorkspaceConversionIndexDecision {
  kind: 'workspace.conversion.index';
  workspaceId: string;
  type: SidebarItem['type'];
}

export interface WorkspaceConversionManifestDecision {
  kind: 'workspace.conversion.manifest';
  config: WorkspaceConfigFile;
  clear: string[];
}

export interface SourceChangeTargetRecordDecision {
  kind: 'workspace.sourceChanges.target.record';
  worktree: WorktreeData;
}

export interface SourceChangeTargetRemovalDecision {
  kind: 'workspace.sourceChanges.target.remove';
  worktreeId: string;
}

export type { SourceChangeBindingsDecision };

export type ArchiveJournalDecision =
  CoreArchiveJournalDecision<DesktopW5RecordTypes>;

export interface WorkspaceDeletionIndexRemovalDecision {
  kind: 'workspace.delete.index';
}
