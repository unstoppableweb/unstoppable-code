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
  CoreTemporaryCompositionCreateDecision,
  CoreTemporaryCompositionIndexDecision,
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
  ArchiveCleanupTombstoneDecision,
  ArchiveRestoreRemovalOutcome,
  ArchivedWorktreeRowRemovalDecision,
  W5RecordReadAuthority,
  WorktreeActivityWatermarkDecision,
  WorktreeAutoDeleteBaselineDecision,
  WorktreeChatBadgesBackfillOutcome,
  WorktreeChatBadgesRecordOutcome,
  WorktreeListRemovalPreconditions,
  WorktreeMergedBaseRetargetDecision,
  W5LifecycleDecisionPort,
} from '@canopy/core-runtime/node/w5/lifecycle-ports';
import type {
  DesktopW5LifecycleTypes,
  WorktreeRecordTarget,
  WorktreeIncarnation,
} from '@canopy/desktop-shared/node/worktree-record-decisions';

import type {
  CanopyJsonRepoEntry,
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
import type { CloudProjectBinding } from '@canopy/protocol/memory-sync';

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

/**
 * The decisions the W5 record functions (CAN-3820, CAN-3821, CAN-3822) apply
 * under the worktree list lock, the decisions the composition records
 * (CAN-3823) apply under the list, manifest and index locks (W6d1), the
 * ownership, seed, Cowork and seen records' decisions (W5c2), and the port
 * that applies them (W6-0).
 *
 * A decision is plain data: it survives JSON serialization and carries no
 * closure. It is host-local, not a portable DTO: `health`, both
 * `recovery.expose-*` kinds, `recovery.record-checkout-repository` and the
 * composition kinds naming repositories or `sourceRepoPath` carry host paths. Each record function admits its request
 * on the host before building one; the decision itself is applied without
 * further validation. They are D9 internal decisions: no key, client
 * revision or idempotency guarantee. A composition decision commits in its
 * caller's W5 boundary step when there is one; otherwise its writer commits
 * it on its own, as before.
 */

/**
 * The desktop's record decision vocabulary: the lifecycle types, with the
 * decision kinds of the families still declared in this file in core's
 * extension slots, so each union below is the one this file declared before.
 */
export interface DesktopW5RecordTypes extends DesktopW5LifecycleTypes {
  readonly worktreeListUpdateExtension:
    | SplitDestinationDecision
    | SourceChangeTargetRecordDecision;
  readonly worktreeListRemovalExtension:
    | SplitDestinationRemovalDecision
    | SourceChangeTargetRemovalDecision;
  readonly workspaceManifestExtension:
    | SharedContainerForkStartPageDecision
    | SourceInitializationDecision
    | WorkspaceConversionManifestDecision
    | SourceChangeBindingsDecision;
  readonly workspaceIndexExtension: WorkspaceConversionIndexDecision;
  readonly workspaceIndexRemovalExtension:
    | SharedContainerForkHideDecision
    | SplitCreatedWorkspaceCleanupDecision
    | WorkspaceDeletionIndexRemovalDecision;
}

// W6-0: the row and list decisions, in core-runtime's `lifecycle-ports.ts`
// since CAN-4098 L6a.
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

/**
 * Applies record decisions to the worktree list, each under the list lock,
 * and returns the record operation's existing outcome. The in-process
 * implementation is `worktree-record-decision-port.ts`, with the list update
 * and removal, manifest and index members in
 * `workspace-record-decision-port.ts` and the ownership and Cowork members in
 * `workspace-ownership-decision-port.ts` and `cowork-record-decision-port.ts`,
 * the workspace-service staging members in
 * `workspace-creation-decision-port.ts`, the branch rename member in
 * `worktree-branch-rename-decision-port.ts`, the archive restore members in
 * `archived-container-restore-decision-port.ts`, the worktree creation
 * members in `worktree-creation-decision-port.ts`, and the archive journal
 * and cleanup members in `worktree-archive-record-decision-port.ts`. The
 * workspace-service staging (W6a1), worktree creation (W6b), row and list
 * (W6-0), composition (W6d1), archive restore (W6e1) and archive journal
 * (W6c1) members are core-runtime's `W5LifecycleDecisionPort`; the overloads
 * below narrow its general W6-0 and W6d1 signatures, ending with them.
 */
export interface W5RecordDecisionPort extends W5LifecycleDecisionPort<DesktopW5RecordTypes> {
  applyWorktreeRowDecision(
    target: WorktreeRecordTarget,
    decision: WorktreeActivityWatermarkDecision,
  ): Promise<WorktreeActivityRecordOutcome>;
  applyWorktreeRowDecision(
    target: WorktreeRecordTarget,
    decision: WorktreeChatBadgesDecision,
  ): Promise<WorktreeChatBadgesRecordOutcome>;
  applyWorktreeRowDecision(
    target: WorktreeRecordTarget,
    decision: WorktreeRecordRowDecision,
  ): Promise<WorktreeRecordOutcome>;
  applyWorktreeRowDecision(
    target: WorktreeRecordTarget,
    decision: WorktreeRowDecision,
  ): Promise<WorktreeRowDecisionOutcome>;
  applyWorktreeListDecision(
    workspaceId: string,
    decision: WorktreeAutoDeleteBaselineDecision,
  ): Promise<WorktreeActivityRecordOutcome>;
  applyWorktreeListDecision(
    workspaceId: string,
    decision: WorktreeMergedBaseRetargetDecision,
  ): Promise<WorktreeBaseRetargetOutcome>;
  applyWorktreeListDecision(
    workspaceId: string,
    decision: WorktreeChatBadgesBackfillDecision,
  ): Promise<WorktreeChatBadgesBackfillOutcome>;
  applyWorktreeListDecision(
    workspaceId: string,
    decision: WorktreeListDecision,
  ): Promise<WorktreeListDecisionOutcome>;
  applyWorktreeListUpdate(
    workspaceId: string,
    decision: CompositionJoinRecordDecision,
    preconditions: WorktreeListPreconditions,
  ): Promise<CompositionJoinRecordOutcome>;
  applyWorktreeListUpdate(
    workspaceId: string,
    decision: CompositionSourceRecordDecision,
    preconditions: WorktreeListPreconditions,
  ): Promise<CompositionSourceRecordOutcome>;
  applyWorktreeListUpdate(
    workspaceId: string,
    decision: PipelineResultsSeenDecision,
    preconditions: WorktreeListPreconditions,
  ): Promise<PipelineResultsSeenOutcome>;
  applyWorktreeListUpdate(
    workspaceId: string,
    decision: WorktreeListUpdateDecision,
    preconditions: WorktreeListPreconditions,
  ): Promise<WorktreeListUpdateOutcome>;
  applyWorktreeListRemoval(
    workspaceId: string,
    decision: WorktreeListRemovalDecision,
    preconditions: WorktreeListRemovalPreconditions,
  ): Promise<WorktreeListRemovalOutcome>;
  applyWorkspaceManifestDecision(
    workspaceId: string,
    decision: WorkspaceManifestDecision,
  ): Promise<void>;
  applyWorkspaceIndexDecision(decision: WorkspaceIndexDecision): Promise<void>;
  applyWorkspaceIndexRemoval(
    workspaceId: string,
    decision: WorkspaceIndexRemovalDecision,
  ): Promise<boolean>;
  applyWorkspaceOwnerDecision(
    workspaceId: string,
    compare: WorkspaceOwnerCompare,
  ): Promise<WorkspaceOwnershipRecordStatus>;
  applyWorkspaceOwnerDecision(
    workspaceId: string,
    decision: OrganizationOwnerRefreshDecision,
  ): Promise<OrganizationOwnerRefreshOutcome>;
  applyWorkspaceOwnerDecision(
    workspaceId: string,
    decision: WorkspaceOwnerCompare | OrganizationOwnerRefreshDecision,
  ): Promise<WorkspaceOwnershipRecordStatus | OrganizationOwnerRefreshOutcome>;
  applyPersonalCatalogIdDecision(
    workspaceId: string,
    decision: PersonalCatalogIdDecision,
    allowed: () => Promise<boolean>,
  ): Promise<string | undefined>;
  applyWorkspaceCloudBindingDecision(
    workspaceId: string,
    compare: WorkspaceCloudBindingCompare,
  ): Promise<WorkspaceOwnershipRecordStatus>;
  applyWorkspaceOwnershipDecision(
    workspaceId: string,
    decision: OrganizationHookBindingsDecision,
  ): Promise<OrganizationHookBindingsOutcome>;
  applyWorkspaceOwnershipDecision(
    workspaceId: string,
    decision: HookExecutionContextsRebindDecision,
  ): Promise<string[]>;
  applyWorkspaceOwnershipDecision(
    workspaceId: string,
    decision: OrganizationPrivateMemoryDecision,
  ): Promise<OrganizationPrivateMemoryStatus>;
  applyWorkspaceOwnershipDecision(
    workspaceId: string,
    decision: WorkspaceOwnershipDecision,
  ): Promise<WorkspaceOwnershipDecisionOutcome>;
  applyAdoptedWorkspaceRelease(
    workspaceId: string,
    decision: AdoptedWorkspaceReleaseDecision,
  ): Promise<boolean>;
  applyCoworkProvisionDecision(
    decision: CoworkProvisionDecision,
  ): Promise<CoworkProvisionOutcome>;
  applyCoworkIndexDecision(
    decision: CoworkMigrationDecision,
  ): Promise<CoworkMigrationOutcome>;
  applyCoworkIndexDecision(
    decision: CoworkDefaultNameDecision,
  ): Promise<CoworkDefaultNameOutcome>;
  applyCoworkIndexDecision(
    decision: CoworkIndexDecision,
  ): Promise<CoworkIndexDecisionOutcome>;
  applyCoworkManifestDecision(
    workspaceId: string,
    decision: CoworkManifestDecision,
  ): Promise<void>;
  // W6a2 (CAN-4814), in `cowork-record-decision-port.ts`.
  applyCoworkCreationAllocation(
    decision: CoworkCreationAllocationDecision,
    admit: (workspaceId: string) => void,
  ): Promise<CoworkSidebarItem>;
  applyCoworkCreationDecision(
    decision: CoworkCreationDecision,
    beforeScaffold: () => void,
  ): Promise<void>;
  applyCoworkCreationManifestDecision(
    workspaceId: string,
    decision: CoworkCreationManifestDecision,
  ): Promise<void>;
  applyCoworkStageDecision(decision: CoworkStageDecision): Promise<boolean>;
  applyCoworkPublishDecision(
    decision: CoworkPublishDecision,
    precheck?: () => Promise<void>,
  ): Promise<CoworkPublishOutcome>;
  applyCoworkMetadataDecision(decision: CoworkMetadataDecision): Promise<void>;
  applyCoworkDiscardDecision(
    decision: CoworkDiscardDecision,
  ): Promise<CoworkDiscardStatus>;
  // W6f1 (CAN-4836), in `worktree-branch-rename-decision-port.ts`.
  applyWorktreeBranchRenameDecision(
    target: WorktreeRecordTarget,
    decision: WorktreeBranchRenameDecision,
  ): Promise<WorktreeRecordOutcome>;
  // W6e1 (CAN-4917), in `archived-container-restore-decision-port.ts`.
  applyArchiveRestoreRecordDecision(
    workspaceId: string,
    decision: ArchiveRestoreRecordDecision,
  ): Promise<ArchiveRestoreRecordOutcome>;
  applyArchiveRestoreRemovalDecision(
    workspaceId: string,
    decision: ArchiveRestoreRemovalDecision,
  ): Promise<ArchiveRestoreRemovalOutcome>;
  // W6c1 (CAN-4952), in `worktree-archive-record-decision-port.ts`.
  /** Whether a row with the id was found. */
  applyArchiveJournalRecord(
    target: WorktreeRecordTarget,
    decision: ArchiveJournalDecision,
  ): Promise<boolean>;
  /** Whether a row with the id was removed. */
  applyArchivedWorktreeRowRemoval(
    target: WorktreeRecordTarget,
    decision: ArchivedWorktreeRowRemovalDecision,
  ): Promise<boolean>;
  applyArchiveCleanupTombstone(
    target: WorktreeRecordTarget,
    decision: ArchiveCleanupTombstoneDecision,
  ): Promise<void>;
}

// ---------------------------------------------------------------------------
// W6d1 (CAN-4410): the workspace composition records (CAN-3823), in
// core-runtime's `lifecycle-ports.ts` since CAN-4098 L6a. Their unions end
// with the kinds `DesktopW5RecordTypes` puts in the extension slots.
// ---------------------------------------------------------------------------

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
export type TemporaryCompositionCreateDecision =
  CoreTemporaryCompositionCreateDecision<DesktopW5RecordTypes>;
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
export type TemporaryCompositionIndexDecision =
  CoreTemporaryCompositionIndexDecision<DesktopW5RecordTypes>;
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

// ---------------------------------------------------------------------------
// W5c2 (CAN-4807): the ownership records (CAN-3819), the organization private
// memory record (CAN-3817), the index seed, the default Cowork provision,
// the legacy Cowork migration and default-name migration (CAN-3818), and the
// sidebar seen record (CAN-3821)
//
// D9 internal decisions: no key, client revision or receipt. None runs in a
// boundary step, so each write commits on its own, as before. Where the
// writer already holds the guard (the ownership writer, the personal catalog
// enrollment, the hook binding and the default-name rename) the port applies
// the decision through that writer unchanged. The materialization's ownership
// compare and the catalog sync's `allowed` are host steps the writer runs on
// its read in the manifest queue; they are port arguments, not decision data.
// The seed decision carries a host path.
// ---------------------------------------------------------------------------

/** What a manifest read in its queue showed; `absent` passes the default config. */
export interface W5ManifestRead {
  authority: 'ok' | 'absent';
  ownerMalformed: boolean;
  memoryMalformed: boolean;
}

/** `updateWorkspaceOwnership`'s outcome. */
export type WorkspaceOwnershipRecordStatus =
  | 'written'
  | 'declined'
  | 'absent'
  | 'unreadable';

/** The authoritative ownership read in the manifest queue. */
export interface WorkspaceOwnershipSnapshot {
  detachedOwner?: WorkspaceDetachedOwner;
  authority: 'ok';
  type: WorkspaceConfigFile['type'];
  owner?: WorkspaceOwnerBinding;
  ownershipTransfer?: WorkspaceOwnershipTransfer;
}

/** Replaces the owner binding and ownership transfer; every other field is kept. */
export interface WorkspaceOwnerDecision {
  kind: 'ownership.owner';
  detachedOwner?: WorkspaceDetachedOwner;
  owner?: WorkspaceOwnerBinding;
  ownershipTransfer?: WorkspaceOwnershipTransfer;
}

/** A host compare on the queued read: the replacement, or `null` to decline. */
export type WorkspaceOwnerCompare = (
  current: WorkspaceOwnershipSnapshot,
) => WorkspaceOwnerDecision | null;

export type OrganizationOwnerBinding = Extract<
  WorkspaceOwnerBinding,
  { type: 'organization' }
>;

/** Moves the fence forward on a re-claim of the same instance. */
export interface OrganizationOwnerRefreshDecision {
  kind: 'ownership.organization.refresh';
  owner: OrganizationOwnerBinding;
}

export interface OrganizationOwnerRefreshOutcome {
  status: WorkspaceOwnershipRecordStatus;
  /** The binding the workspace holds after the decision; absent when it is bound to anything else. */
  held?: OrganizationOwnerBinding;
}

/** Enrolls a Personal workspace, allocating its id when it has none. */
export interface PersonalCatalogIdDecision {
  kind: 'ownership.personal-catalog-id';
}

/** The manifest a cloud project binding (CAN-5190) decides from. */
export interface WorkspaceCloudBindingSnapshot {
  type: WorkspaceConfigFile['type'];
  owner: WorkspaceOwnerBinding | undefined;
  personalCatalogId: string | undefined;
  temporary: boolean;
  cloudBinding: CloudProjectBinding | undefined;
  /** The repositories this device does not clone (`suppressedRepoIds`). */
  suppressedRepoIds: readonly string[];
}

/**
 * Decides a workspace's cloud project binding from the one read in the
 * manifest queue: the replacement (`undefined` removes it), or `null` to
 * leave the workspace as it is. `suppressedRepoIds`, when given, replaces the
 * workspace's declined repositories in the same write (CAN-5192).
 */
export type WorkspaceCloudBindingCompare = (
  current: WorkspaceCloudBindingSnapshot,
) => {
  cloudBinding: CloudProjectBinding | undefined;
  suppressedRepoIds?: readonly string[];
} | null;

/** Binds inherited organization hooks in the local hooks. */
export interface OrganizationHookBindingsDecision {
  kind: 'ownership.hook-bindings';
  /** The workspace root when omitted. */
  repoId?: string;
  sourceHooks: WorkspaceConfigFile['hooks'];
  localHooks: WorkspaceConfigFile['hooks'];
  owner: WorkspaceOwnerBinding | undefined;
}

export interface OrganizationHookBindingsOutcome {
  hooks: WorkspaceConfigFile['hooks'];
  owner: WorkspaceOwnerBinding | undefined;
}

/** Rebinds machine-local hook actions after an owner change; writes only when one moved. */
export interface HookExecutionContextsRebindDecision {
  kind: 'ownership.hook-contexts.rebind';
  previousContext: string;
  nextContext: string;
}

/**
 * Checks the binding on the manifest read in its queue, writing no manifest,
 * then applies its targeted index removal there.
 */
export interface AdoptedWorkspaceReleaseDecision {
  kind: 'ownership.adoption.release';
  /** The claim instance the adoption bound the workspace to. */
  instanceId: string;
  index: AdoptedWorkspaceIndexReleaseDecision;
}

/** Removes only this workspace's index entry; the others keep their order. */
export interface AdoptedWorkspaceIndexReleaseDecision {
  kind: 'ownership.adoption.release.index';
  workspaceId: string;
}

/** The release check on the queued manifest read. */
export type AdoptedWorkspaceReleaseCheck =
  | 'absent'
  | 'owner-unreadable'
  | 'bound-elsewhere'
  | 'bound';

/** Records an organization project's inherited policy and its marker. */
export interface OrganizationPrivateMemoryDecision {
  kind: 'ownership.private-memory';
  organizationId: string;
  projectId: string;
  privateMemory: boolean;
}

/**
 * `refused`: the manifest is missing, its owner or policy is unreadable, or it
 * is bound elsewhere; nothing was written.
 */
export type OrganizationPrivateMemoryStatus =
  | 'recorded'
  | 'unchanged'
  | 'refused';

/** The ownership decisions that read and write only the manifest. */
export type WorkspaceOwnershipDecision =
  | OrganizationHookBindingsDecision
  | HookExecutionContextsRebindDecision
  | OrganizationPrivateMemoryDecision;

export type WorkspaceOwnershipDecisionOutcome =
  | OrganizationHookBindingsOutcome
  | string[]
  | OrganizationPrivateMemoryStatus;

/**
 * Provisions the default Cowork workspace from the index and manifest read
 * under their queues: its manifest is decided inside the index update, and
 * its home is scaffolded there before the index is published.
 */
export interface CoworkProvisionDecision {
  kind: 'cowork.provision';
  workspaceId: string;
  owner?: WorkspaceOwnerBinding;
  publishToIndex: boolean;
  /** The default name and creation time. */
  name: string;
  createdAt: string;
}

/** Each pass of the provisioning manifest update. */
export interface CoworkProvisionManifestPass {
  item: CoworkSidebarItem;
  changed: boolean;
  scaffold: boolean;
  deferManifest?: boolean;
}

export interface CoworkProvisionOutcome {
  item: CoworkSidebarItem;
  notify: boolean;
  /** An unbound default's manifest, created after the index entry. */
  deferredManifest?: CoworkSidebarItem;
}

/** Allocates or reuses a migrated legacy Cowork identity under the index queue. */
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

/** Renames the entry only while it still has one of `onlyWhenNamed`. */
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

/** The Cowork decisions that write only the index. */
export type CoworkIndexDecision =
  | CoworkMigrationDecision
  | CoworkDefaultNameDecision;

export type CoworkIndexDecisionOutcome =
  | CoworkMigrationOutcome
  | CoworkDefaultNameOutcome;

/** Creates an unbound default's absent manifest after its index entry. */
export interface CoworkProvisionManifestDecision {
  kind: 'cowork.provision.manifest';
  item: CoworkSidebarItem;
}

/** Writes a migrated workspace's Cowork type and settings, keeping unknown ones. */
export interface CoworkMigrationManifestDecision {
  kind: 'cowork.migration.manifest';
  cowork?: CoworkWorkspaceSettings;
}

export type CoworkManifestDecision =
  | CoworkProvisionManifestDecision
  | CoworkMigrationManifestDecision;

/** Applies a seen delta to the named incarnation only. */
export interface PipelineResultsSeenDecision {
  kind: 'pipelineResults.markSeen';
  worktree: WorktreeIncarnation;
  seen: readonly string[];
  unseen: readonly string[];
}

export interface PipelineResultsSeenOutcome extends WorktreeListUpdateOutcome {
  /** Executions the last matching pass newly marked seen. */
  newlySeen: string[];
}

// ---------------------------------------------------------------------------
// W6a2 (CAN-4814): the remaining Cowork records (CAN-3818): create, stage,
// publish, the import, install and blueprint metadata changes, and discard
//
// D9 internal decisions: no key, client revision or receipt. A create commits
// in its reserved creation boundary step (W6a1's helpers, unchanged); every
// other record commits each write on its own, as before. The creation
// identity probe, the pre-scaffold effects marker and the publish precheck
// are host steps passed to the port, not decision data. A create's external
// folder is a host path; discard never removes it.
// ---------------------------------------------------------------------------

/**
 * Selects a new Cowork identity under the index queue, past every indexed,
 * pending and occupied one, and builds its item. Writes nothing.
 */
export interface CoworkCreationAllocationDecision {
  kind: 'cowork.create.allocate';
  /** Trimmed and non-empty. */
  name: string;
  createdAt: string;
  /** A host path: the attached folder of an external workspace. */
  externalPath?: string;
  installedFromTemplateExternalId?: string;
  owner?: WorkspaceOwnerBinding;
  /** Identities reserved by creations still pending; never reused. */
  pendingIds: readonly string[];
}

/**
 * Publishes an allocated identity: a bound manifest inside the index update,
 * a managed home scaffolded before the index, then the index entry. An
 * unbound manifest follows as a `cowork.create.manifest` decision.
 */
export interface CoworkCreationDecision {
  kind: 'cowork.create';
  item: CoworkSidebarItem;
}

/** Creates the absent manifest of a new Cowork identity. */
export interface CoworkCreationManifestDecision {
  kind: 'cowork.create.manifest';
  item: CoworkSidebarItem;
}

/**
 * Stores a staged organization workspace's initial manifest, or refreshes
 * only the owner of one this project already holds. Writes no index.
 */
export interface CoworkStageDecision {
  kind: 'cowork.stage';
  item: CoworkSidebarItem;
  owner: WorkspaceOwnerBinding;
}

/**
 * Publishes a staged manifest under its index entry, keeping other entries
 * and manifest fields; the same name and binding write nothing.
 */
export interface CoworkPublishDecision {
  kind: 'cowork.publish';
  workspaceId: string;
  /** Trimmed. */
  name: string;
  owner: WorkspaceOwnerBinding;
}

export interface CoworkPublishOutcome {
  item: CoworkSidebarItem;
  changed: boolean;
}

/**
 * The non-settings Cowork metadata changes: each applies only its own fields
 * to the manifest read in its queue, keeping hidden Cowork fields.
 */
export type CoworkMetadataDecision =
  | {
      kind: 'cowork.metadata.import';
      workspaceId: string;
      /** The bundle's name, when its caller passes one; renames the entry. */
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

/**
 * Removes the metadata directory of an unpublished staged workspace this
 * organization project still owns, matched by project, not claim instance.
 * Commits nothing.
 */
export interface CoworkDiscardDecision {
  kind: 'cowork.discard';
  workspaceId: string;
  projectId: string;
}

/**
 * `removed` removed the metadata directory. Every other status removed
 * nothing: the index cannot show every entry, the workspace is published, or
 * the manifest is absent, unreadable, has an unreadable owner or is not this
 * project's unpublished Cowork staging.
 */
export type CoworkDiscardStatus =
  | 'removed'
  | 'index-unavailable'
  | 'published'
  | 'kept';

/** What a manifest read in the manifest queue showed, for a discard. */
export interface CoworkDiscardManifestRead {
  authority: W5RecordReadAuthority;
  ownerMalformed: boolean;
  type: WorkspaceConfigFile['type'];
  owner?: WorkspaceOwnerBinding;
}

// ---------------------------------------------------------------------------
// W6f1 (CAN-4836): the branch rename record (CAN-3820)
//
// The record step of `core.worktree.branch.rename`, after its Git rename. Not
// a D9 decision: it commits in the rename's boundary step under the list lock
// and the expected worktree revision, so a keyed attempt saves its receipt
// after it, and a failure after Git leaves the attempt recovery-required.
// Admission, the name checks and the Git rename stay host steps.
// ---------------------------------------------------------------------------

/**
 * Records a checkout's renamed branch on its row: a root or single-repository
 * rename moves the sidebar branch, and any rename clears the PR status, which
 * belonged to the old name.
 */
export interface WorktreeBranchRenameDecision {
  kind: 'worktree.branch.rename';
  /** The name Git renamed the branch to, stored as given: not trimmed. */
  branchName: string;
  updatesSidebarBranch: boolean;
}

// ---------------------------------------------------------------------------
// W6e1 (CAN-4917): the archive restore records (CAN-3824), in core-runtime's
// `lifecycle-ports.ts` since CAN-4098 L6a.
// ---------------------------------------------------------------------------

export type ArchiveRestoreRecordDecision =
  CoreArchiveRestoreRecordDecision<DesktopW5RecordTypes>;
export type ArchiveRestoreRemovalDecision =
  CoreArchiveRestoreRemovalDecision<DesktopW5RecordTypes>;
export type ArchiveRestoreRecordDecided =
  CoreArchiveRestoreRecordDecided<DesktopW5RecordTypes>;
export type ArchiveRestoreRecordOutcome =
  CoreArchiveRestoreRecordOutcome<DesktopW5RecordTypes>;

// ---------------------------------------------------------------------------
// W6e2 (CAN-4927): the shared-container fork metadata records (CAN-3824)
//
// Start-page publication stays in the fork's manifest boundary step (X3).
// Fallback hide stays outside any boundary step (X4): it removes only the
// index entry, never the workspace files. Admission and rollback triggers
// stay on the host; neither decision adds a receipt or an effects marker.
// ---------------------------------------------------------------------------

export interface SharedContainerForkStartPageDecision {
  kind: 'sharedContainer.fork.start-page';
  startPage: NonNullable<WorkspaceConfigFile['startPage']>;
}

export interface SharedContainerForkHideDecision {
  kind: 'sharedContainer.fork.hide';
}

// W6d2 (CAN-4930): split destination records and created-project cleanup.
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

/** Unlike composition removal, a replacement incarnation is kept, not refused. */
export interface SplitDestinationRemovalDecision {
  kind: 'split.destination.remove';
  worktree: WorktreeIncarnation;
}

/** The host proved the locked list empty and found no rollback data. */
export interface SplitCreatedWorkspaceCleanupDecision {
  kind: 'split.created-workspace.cleanup';
}

// W6f2 (CAN-4942): source initialization and type-conversion records.
// Host-local decisions after repository effects; the host keeps admission,
// boundary steps, repair, journals and the final receipt-only decision.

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
  /** Mapped fields explicitly cleared; survives JSON's omission of undefined. */
  clear: string[];
}

// W6f3 (CAN-4943): source-change records (CAN-3819).
// The target row commits in the foreground boundary step; its rollback
// removal and the background repository bindings keep their existing
// triggers outside it. The host keeps admission, checkout, `canopy.json`,
// `onApplied`, the foreground receipt and all background repository work.

/** Appends a created target's row once; any row at its id is refused. */
export interface SourceChangeTargetRecordDecision {
  kind: 'workspace.sourceChanges.target.record';
  worktree: WorktreeData;
}

/** Rolls back a created target's row by id, as the legacy rollback did. */
export interface SourceChangeTargetRemovalDecision {
  kind: 'workspace.sourceChanges.target.remove';
  worktreeId: string;
}

/** Binds local repositories to the applied `canopy.json` over the queued read. */
export interface SourceChangeBindingsDecision {
  kind: 'workspace.sourceChanges.bindings';
  manifestRepositories: Pick<CanopyJsonRepoEntry, 'id' | 'name' | 'url'>[];
  repositoryAdds: { repoId: string; repoPath?: string }[];
  repositoryRemovals: string[];
}

// W6c1 (CAN-4952): archive journal, row removal and cleanup finalization
// records (CAN-3811), in core-runtime's `lifecycle-ports.ts` since CAN-4098
// L6a, with their co-location contract.

export type ArchiveJournalDecision =
  CoreArchiveJournalDecision<DesktopW5RecordTypes>;

// ---------------------------------------------------------------------------
// W6c2 (CAN-4961): the workspace deletion index removal (CAN-3809)
//
// Code and Cowork deletions remove the project's index entry through the
// settled X4 removal member. Admission, the destructive lifecycle and its
// journal, the commit with its index lock and revision, teardown, directory
// removal and every receipt stay on the host.
// ---------------------------------------------------------------------------

/** Removes a deleted project's index entry; its files go in later host steps. */
export interface WorkspaceDeletionIndexRemovalDecision {
  kind: 'workspace.delete.index';
}
