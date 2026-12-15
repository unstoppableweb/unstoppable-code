import type { DestructiveRecoveryRecord } from '@canopy/protocol/remote-control/shell/lifecycle-journal';
import type { DestructiveJournalInspection } from './destructive-journal';

/*
 * The W5 lifecycle vocabulary and ports (CAN-4096 P0): the W6a1 workspace
 * creation and W6b worktree reservation decisions, the port that applies
 * them, and the destructive lifecycle journal port. CAN-4098 L6a adds the
 * W6-0 row and list, W6d1 composition, W6e1 archive restore and W6c1 archive
 * journal decisions. The decisions are generic over the host's item and row
 * types, which core carries but never reads.
 */

/** The host types a lifecycle decision carries. */
export interface W5LifecycleTypes {
  readonly item: unknown;
  readonly singleRepoItem: unknown;
  readonly multiRepoItem: unknown;
  /** What a whole-sidebar write returns. */
  readonly itemsFile: unknown;
  readonly worktree: unknown;
  /** A create's recorded setup phase. */
  readonly creationPhase: unknown;
  readonly healthIssue: unknown;
  // W6-0, W6d1, W6e1, W6c1 (CAN-4098 L6a).
  /** A row's identity field and `createdAt` (`CoreWorktreeIncarnation`). */
  readonly worktreeIncarnation: unknown;
  readonly chatBadgesSummary: unknown;
  readonly prStatus: unknown;
  readonly discovery: unknown;
  /** One base a merged-branch retarget moved. */
  readonly dependentBaseBranchUpdate: unknown;
  readonly compatibilitySymlink: unknown;
  readonly adhocTransitionSource: unknown;
  /** The source row fields a composition join records and its undo restores. */
  readonly compositionSourceFields: unknown;
  readonly workspaceRepo: unknown;
  /** An index entry without its order. */
  readonly workspaceIndexEntryFields: unknown;
  /** A single-repo row's branch deletion guard; carries a host path. */
  readonly pendingBranchDeletion: unknown;
  /** A multi-repo row's branch deletion guards; carry host paths. */
  readonly pendingBranchDeletions: unknown;
  /*
   * Host decision kinds a member also applies that belong to families not yet
   * in core (W6d2 split, W6e2 shared-container fork, W6f2 source
   * initialization and conversion, W6f3 source change, W6c2 workspace
   * deletion). Each family's leg moves its kinds here and narrows its slot.
   */
  readonly worktreeListUpdateExtension: W5HostDecisionKind;
  readonly worktreeListRemovalExtension: W5HostDecisionKind;
  readonly workspaceManifestExtension: W5HostDecisionKind;
  readonly workspaceIndexExtension: W5HostDecisionKind;
  readonly workspaceIndexRemovalExtension: W5HostDecisionKind;
}

/** A host decision core carries but never reads beyond its kind. */
export interface W5HostDecisionKind {
  readonly kind: string;
}

export interface WorktreeRecordTarget {
  workspaceId: string;
  worktreeId: string;
}

/**
 * A worktree incarnation: a different `createdAt` is another worktree. `Key`
 * is the row's identity field.
 */
export type CoreWorktreeIncarnation<
  Worktree extends { createdAt: unknown },
  Key extends keyof Worktree,
> = Pick<Worktree, Key | 'createdAt'>;

// ---------------------------------------------------------------------------
// W6a1 (CAN-4815): workspace-service staging (CAN-3806, CAN-3812, CAN-3813):
// a find-or-create addition, and a create's or an import's publication
//
// D9 internal decisions: no key, client revision or receipt. Each applies
// through the whole-sidebar writer the records used, unchanged: its index
// merge, unreadable-project preservation and post-commit registries stay that
// writer's, shared with Cowork deletion. A create or import commits in its
// reserved creation boundary step, a scoped addition in its caller's step; an
// unscoped addition commits each write on its own, as before. Admission, id
// allocation and the effects marker stay host steps. Items carry host paths.
// ---------------------------------------------------------------------------

/**
 * Adds a find-or-create destination. A `workspace` scope writes only this
 * workspace's files and keeps every other entry, as its caller's step locks
 * only them; a `sidebar` scope rewrites the sidebar read in the workspace
 * mutation queue, keeping `preserveWorkspaceIds` as persisted.
 */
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

/**
 * Publishes a created or imported repository project: only the addition,
 * binding its owner and keeping every other entry.
 */
export interface CoreWorkspaceCreationPublishDecision<
  T extends W5LifecycleTypes,
> {
  kind: 'workspace.create.publish';
  item: T['item'];
}

/**
 * Publishes an imported multi-repo project and its new member projects
 * together, keeping every other entry and every owner binding on disk.
 */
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

/** The whole-sidebar write a W6a1 decision makes. */
export interface CoreWorkspaceSidebarWrite<T extends W5LifecycleTypes> {
  items: T['item'][];
  options: {
    preserveEmptyTemporary?: false;
    preserveUnmentionedWorkspaceIds?: true;
    preserveWorkspaceIds?: string[];
    replaceOwnershipWorkspaceIds?: string[];
  };
}

// W6b (CAN-4947): worktree creation records (CAN-3810).
// The reservation commits in `core.worktree.create`'s reservation step, under
// its optional expected worktrees collection revision. The setup records
// commit on their own, except a keyed needs-repair retention, which commits
// with its receipt; a created outcome still ends with the receipt-only
// decision. The host keeps admission, the metadata reservation, the effects
// markers, Git, cancellation, rollback triggers and every receipt.

/**
 * Leads the list with a reserved row. An id already listed is a collision and
 * writes nothing; a listed branch or checkout path is refused.
 */
export interface CoreWorktreeCreationReservationDecision<
  T extends W5LifecycleTypes,
> {
  kind: 'worktree.create.reserve';
  /** The `git-pending` row; its checkouts carry host paths. */
  worktree: T['worktree'];
  sidebarItemGroupId?: string;
}

export interface WorktreeCreationReservationPreconditions {
  /** The worktrees collection revision the reservation expects. */
  expectedRevision?: number;
}

export interface WorktreeCreationReservationOutcome {
  status: 'reserved' | 'collision';
}

/** A reserved row's incarnation: the setup reference of its create. */
export interface ReservedWorktreeTarget extends WorktreeRecordTarget {
  createdAt: string;
}

/** Records a promoted checkout's branch and base, completing its creation. */
export type WorktreeCreationPromoteDecision =
  | {
      kind: 'worktree.create.promote';
      workspaceKind: 'single-repo';
      branchName: string;
      /** Absent clears the row's base. */
      trackedBaseBranch?: string;
    }
  | {
      kind: 'worktree.create.promote';
      workspaceKind: 'multi-repo';
      branchName: string;
      /** Absent clears the row's bases. */
      trackedRepoBaseBranches?: Record<string, string>;
    };

/**
 * The records a create's setup makes on its reserved row. There, each refuses
 * a changed branch another row holds.
 */
export type CoreWorktreeCreationSetupDecision<T extends W5LifecycleTypes> =
  | {
      kind: 'worktree.create.phase';
      /** Absent keeps the recorded phase. */
      phase?: T['creationPhase'];
      recoveryRequired: boolean;
      healthIssue?: T['healthIssue'];
    }
  | { kind: 'worktree.create.branch'; branchName: string }
  | WorktreeCreationPromoteDecision;

/** Removes a reserved row's incarnation, applying the requested order. */
export interface WorktreeCreationReservationRemovalDecision {
  kind: 'worktree.create.reservation.remove';
  remainingWorktreeOrder?: readonly string[];
  /** Applies the order only when the remaining rows still read in this order. */
  expectedRemainingWorktreeOrder?: readonly string[];
}

// ---------------------------------------------------------------------------
// W6-0 (CAN-4098 L6a moves them from desktop main): the W5 record decisions
// (CAN-3820, CAN-3821, CAN-3822) applied under the worktree list lock
//
// A decision is plain data: it survives JSON serialization and carries no
// closure. It is host-local, not a portable DTO: `health`, both
// `recovery.expose-*` kinds and the composition kinds naming repositories or
// `sourceRepoPath` carry host paths. Each record function admits its request
// on the host before building one; the decision itself is applied without
// further validation. They are D9 internal decisions: no key, client
// revision or idempotency guarantee.
// ---------------------------------------------------------------------------

/**
 * The caller of a badge record, which decides the merge: a chat commit
 * replaces the summary with the one derived from the committed chats; the
 * launch backfill only fills a missing summary or adds `chatName` to an older
 * one, so it never replaces badges a live commit wrote after its read.
 */
export type WorktreeChatBadgesSource = 'chat_commit' | 'launch_backfill';

/**
 * `health-check` is the user's explicit retry (`worktree:health-check`): a
 * broken result always refreshes the stored issue and its `checkedAt`.
 * `diff-stats` is the background check of `worktree:diff-stats-batch`: an
 * issue equal to the stored one keeps the stored `checkedAt` and writes
 * nothing.
 */
export type WorktreeHealthRecordSource = 'health-check' | 'diff-stats';

export interface WorktreeActivityWatermarkDecision {
  kind: 'activity.watermark';
  /** A normalized ISO timestamp. */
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
      /** Trimmed. */
      branchName: string;
      /** A root or single-repository change also moves the sidebar branch. */
      updatesSidebarBranch: boolean;
    }
  | { kind: 'git.pr-status'; status: T['prStatus'] | null }
  | { kind: 'git.split-child-grouping' }
  | {
      kind: 'git.split-original-retarget';
      /** Trimmed. */
      branchName: string;
      /** Trimmed. */
      trackedBaseBranch: string;
    };

export interface CoreWorktreeHealthDecision<T extends W5LifecycleTypes> {
  kind: 'health';
  source: WorktreeHealthRecordSource;
  /** Null when the worktree validated healthy. Carries host paths. */
  issue: T['healthIssue'] | null;
}

export type CoreWorktreeDiscoveryDecision<T extends W5LifecycleTypes> =
  | { kind: 'discovery.environment'; discovery: T['discovery'] }
  | { kind: 'discovery.branch-prompt'; sent: boolean };

/**
 * A display label the summary helper generated and validated. It applies only
 * while the row has no label or a provisional generated one, so a manual
 * label is never replaced.
 */
export interface WorktreeGeneratedLabelDecision {
  kind: 'label.generated';
  /** Normalized by `normalizeGeneratedWorktreeLabel`. */
  label: string;
  provisional: boolean;
}

/**
 * Each names the row incarnation launch observed by its `createdAt`; a
 * different incarnation is `not-found`.
 */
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
      /** A host path. */
      worktreePath: string;
    }
  | {
      kind: 'recovery.expose-split-reservation';
      createdAt: string;
      /** A host path. */
      worktreePath: string;
    }
  | {
      /**
       * A member checkout repair or add-repository made, or repair verified,
       * from `repositoryPath`: an existing `creation.checkouts` entry for
       * `checkoutPath` naming another repository is rewritten to name it.
       */
      kind: 'recovery.record-checkout-repository';
      createdAt: string;
      /** A host path. */
      checkoutPath: string;
      /** A host path. */
      repositoryPath: string;
    };

/** The row decisions whose outcome is a `CoreWorktreeRecordOutcome`. */
export type CoreWorktreeRecordRowDecision<T extends W5LifecycleTypes> =
  | CoreWorktreeGitRowDecision<T>
  | CoreWorktreeHealthDecision<T>
  | CoreWorktreeDiscoveryDecision<T>
  | WorktreeGeneratedLabelDecision
  | WorktreeRecoveryDecision;

/** A decision that changes at most one row. */
export type CoreWorktreeRowDecision<T extends W5LifecycleTypes> =
  | WorktreeActivityWatermarkDecision
  | CoreWorktreeChatBadgesDecision<T>
  | CoreWorktreeRecordRowDecision<T>;

export interface WorktreeAutoDeleteBaselineDecision {
  kind: 'activity.auto-delete-baseline';
  /** A normalized ISO timestamp. */
  touchedAt: string;
}

export interface WorktreeMergedBaseRetargetDecision {
  kind: 'git.merged-base-retarget';
  /** `null` for a single-repository workspace's scalar base. */
  repoIds: Array<string | null>;
  /** Trimmed. */
  mergedBranchName: string;
  /** Trimmed. */
  mergedIntoBranchName: string;
  mergedWorktreeId?: string;
}

/**
 * The launch backfill's summaries for one workspace, each merged into its row
 * by the `launch_backfill` rule of a `chatBadges` row decision, all in one
 * list write. A worktree id with no row is skipped.
 */
export interface CoreWorktreeChatBadgesBackfillDecision<
  T extends W5LifecycleTypes,
> {
  kind: 'chatBadges.backfill';
  summaries: Array<{ worktreeId: string; summary: T['chatBadgesSummary'] }>;
}

/** A decision over the whole worktree list of one workspace. */
export type CoreWorktreeListDecision<T extends W5LifecycleTypes> =
  | WorktreeAutoDeleteBaselineDecision
  | WorktreeMergedBaseRetargetDecision
  | CoreWorktreeChatBadgesBackfillDecision<T>;

export interface WorktreeDecisionContext {
  /** The clock, read once per pass of the locked updater. */
  now: Date;
}

/**
 * `recorded` wrote the row; `unchanged` found the row already in that state
 * and wrote nothing; `not-found` found no such row (or a different
 * incarnation of it) and wrote nothing.
 */
export type WorktreeRecordStatus = 'recorded' | 'unchanged' | 'not-found';

export interface CoreWorktreeRecordOutcome<T extends W5LifecycleTypes> {
  status: WorktreeRecordStatus;
  /** The persisted row after the record, or null when it was not found. */
  worktree: T['worktree'] | null;
}

export interface CoreWorktreeActivityRecordOutcome<T extends W5LifecycleTypes> {
  /**
   * The rows the record matched, as committed. A row whose watermark was
   * already as recent is included unchanged; an unknown worktree matches none.
   */
  worktrees: T['worktree'][];
  /** Whether a watermark advanced, so the list was written. */
  changed: boolean;
}

export interface WorktreeChatBadgesRecordOutcome {
  /** `unchanged`: the stored summary already matched, so nothing was written. */
  status: 'recorded' | 'unchanged' | 'not-found';
}

export interface WorktreeChatBadgesBackfillOutcome {
  /** The worktrees whose summary was written, in list order; empty wrote nothing. */
  recordedWorktreeIds: string[];
}

export interface CoreWorktreeBaseRetargetOutcome<T extends W5LifecycleTypes> {
  /** `unchanged` when no base tracked the merged branch; nothing was written. */
  status: 'recorded' | 'unchanged';
  /** Each base moved, in list order, for the renderer's event. */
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

// ---------------------------------------------------------------------------
// W6d1 (CAN-4410): the workspace composition records (CAN-3823)
//
// The committed composition records and their rollbacks, applied under the
// list, manifest and index locks. A composition decision commits in its
// caller's W5 boundary step when there is one; otherwise its writer commits
// it on its own, as before. A rollback is applied as an internal decision
// under the caller's ambient scope: it opens no boundary step. Each union
// ends with its host extension slot (see `W5LifecycleTypes`).
// ---------------------------------------------------------------------------

/** What a read of a list, manifest or index proved. */
export type W5RecordReadAuthority = 'ok' | 'absent' | 'partial' | 'unreadable';

/**
 * X1: what a list update requires of the list read under its lock. A list
 * that fails them is refused with the host's unreadable-registry error before
 * the decision applies.
 */
export interface CoreWorktreeListPreconditions<T extends W5LifecycleTypes> {
  /** Refuse an unreadable or partial list. */
  requireAuthoritativeRead?: boolean;
  /** Refuse an absent list. */
  requireExistingList?: boolean;
  /**
   * Removed incarnations the update may add back despite their tombstones.
   * A committed write clears the tombstone of each one it persists, and no
   * other.
   */
  restoreWorktrees?: readonly T['worktreeIncarnation'][];
}

/** X2: what a list removal requires, and when it tombstones removed rows. */
export interface WorktreeListRemovalPreconditions {
  requireAuthoritativeRead?: boolean;
  requireExistingList?: boolean;
}

/** Records the joined destination row once; a retry keeps it. */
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

/** Undoes the fields a join wrote into an existing row, where still current. */
export interface CoreCompositionJoinUndoDecision<T extends W5LifecycleTypes> {
  kind: 'composition.join.undo';
  worktree: T['worktreeIncarnation'];
  before: T['worktree'];
  written: T['worktree'];
}

/** Marks the source row's absorption of the joined worktree. */
export interface CoreCompositionSourceRecordDecision<
  T extends W5LifecycleTypes,
> {
  kind: 'composition.source.record';
  worktree: T['worktreeIncarnation'];
  trackedBranches?: Record<string, string>;
  compatibilitySymlinks: T['compatibilitySymlink'][];
  transition: T['adhocTransitionSource'];
}

/** Undoes the source fields a join wrote, where still current. */
export interface CoreCompositionSourceUndoDecision<T extends W5LifecycleTypes> {
  kind: 'composition.source.undo';
  worktree: T['worktreeIncarnation'];
  before: T['compositionSourceFields'];
  written: T['compositionSourceFields'];
}

/**
 * Adds back only the removed rows that are missing, each before the next row
 * of `order` still present; current rows, fields and order are kept.
 */
export interface CoreCompositionRowsRestoreDecision<
  T extends W5LifecycleTypes,
> {
  kind: 'composition.rows.restore';
  rows: readonly T['worktree'][];
  /** Identity-only anchors read under the removal lock. */
  order?: readonly string[];
}

/** Seeds a temporary project's empty list, and its manifest under that lock. */
export interface CoreTemporaryCompositionCreateDecision<
  T extends W5LifecycleTypes,
> {
  kind: 'composition.temporary.create';
  /** Applied inside the list update, once the list read proved it absent. */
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

/** Removes only the named incarnation; another one at its id is refused. */
export interface CoreCompositionRowRemoveDecision<T extends W5LifecycleTypes> {
  kind: 'composition.row.remove';
  worktree: T['worktreeIncarnation'];
}

export type CoreWorktreeListRemovalDecision<T extends W5LifecycleTypes> =
  | CoreCompositionRowRemoveDecision<T>
  | T['worktreeListRemovalExtension'];

/** Removes the repositories this composition added, by id and path. */
export interface CoreCompositionRepositoriesUndoDecision<
  T extends W5LifecycleTypes,
> {
  kind: 'composition.repositories.undo';
  repositories: readonly T['workspaceRepo'][];
}

/** Creates an absent temporary project manifest. */
export interface CoreTemporaryCompositionManifestDecision<
  T extends W5LifecycleTypes,
> {
  kind: 'composition.temporary.manifest';
  repos: T['workspaceRepo'][];
  temporarySourceWorkspaceIds?: string[];
  temporaryRepoIdentityKeys?: string[];
}

/** Promotes a temporary project, renaming its index entry under the lock. */
export interface CompositionPromotionDecision {
  kind: 'composition.promote';
  /** A host path. */
  sourceRepoPath: string;
  /** Applied inside the manifest update, between its checks and its change. */
  index: CompositionPromotionIndexDecision;
}

export type CoreWorkspaceManifestDecision<T extends W5LifecycleTypes> =
  | CoreCompositionRepositoriesUndoDecision<T>
  | CoreTemporaryCompositionManifestDecision<T>
  | CompositionPromotionDecision
  | T['workspaceManifestExtension'];

/** Appends a temporary project's entry; an index that leaves entries out is refused. */
export interface CoreTemporaryCompositionIndexDecision<
  T extends W5LifecycleTypes,
> {
  kind: 'composition.temporary.index';
  entry: T['workspaceIndexEntryFields'];
}

/** Renames a multi-repo project's entry. */
export interface CompositionPromotionIndexDecision {
  kind: 'composition.promote.index';
  workspaceId: string;
  /** Trimmed. */
  name: string;
}

export type CoreWorkspaceIndexDecision<T extends W5LifecycleTypes> =
  | CoreTemporaryCompositionIndexDecision<T>
  | CompositionPromotionIndexDecision
  | T['workspaceIndexExtension'];

/**
 * A failed composition's targeted index removal (F8). It removes only this
 * project's entry; the remaining entries are renumbered and the post-commit
 * registry, remembered sidebar ids and Portal notification follow, as for
 * every index entry removal.
 */
export interface CompositionDestinationCleanupDecision {
  kind: 'composition.destination.cleanup';
}

export type CoreWorkspaceIndexRemovalDecision<T extends W5LifecycleTypes> =
  | CompositionDestinationCleanupDecision
  | T['workspaceIndexRemovalExtension'];

export interface CoreWorktreeListUpdateOutcome<T extends W5LifecycleTypes> {
  /** The list as committed, or as read when nothing was written. */
  worktrees: T['worktree'][];
}

/** What the last pass that wrote the joined row read and wrote. */
export interface CoreCompositionJoinRecorded<T extends W5LifecycleTypes> {
  /** Absent when the pass appended a new row. */
  before?: T['worktree'];
  written: T['worktree'];
}

export interface CoreCompositionJoinRecordOutcome<
  T extends W5LifecycleTypes,
> extends CoreWorktreeListUpdateOutcome<T> {
  /** Absent when no pass wrote: a retry found the row recorded. */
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
  /** Exactly the rows removed under the lock. */
  rows: T['worktree'][];
  /** The ids of every row the removal read under the lock, in list order. */
  order: string[];
}

// ---------------------------------------------------------------------------
// W6e1 (CAN-4917): the archive restore records (CAN-3824)
//
// The destination row of a files-only (version-3) restore of
// `core.archive.container.restore`, after its staged files are copied, and
// its removal when the restore rolls back. Not D9 decisions: the record
// commits in the restore's boundary step under the list lock and the expected
// worktree collection revision, so a keyed attempt saves its receipt after
// it, and a failure after the files leaves the attempt recovery-required. The
// removal keeps its original path, outside any boundary step. Admission, the
// file, chat, Git and archive effects and the committed-list recheck stay
// host steps.
// ---------------------------------------------------------------------------

/**
 * Adds a restore's staged destination row after the rows the list holds, once:
 * a row of the same incarnation is the same destination, and a row of another
 * incarnation at its id is refused.
 */
export interface CoreArchiveRestoreRecordDecision<T extends W5LifecycleTypes> {
  kind: 'archive.container.restore.record';
  /** The staged row, naming its archive in `restoredFromFilesOnlyArchiveId`. */
  worktree: T['worktree'];
}

/** Removes a restore's destination row only while that incarnation holds its id. */
export interface CoreArchiveRestoreRemovalDecision<T extends W5LifecycleTypes> {
  kind: 'archive.container.restore.remove';
  worktree: T['worktreeIncarnation'];
}

/**
 * What the locked pass decided: `recorded` added the row, `already-recorded`
 * found its incarnation, and `identity-changed` found another incarnation at
 * its id and wrote nothing. `worktree` is the row added or found.
 */
export interface CoreArchiveRestoreRecordDecided<T extends W5LifecycleTypes> {
  status: 'recorded' | 'already-recorded' | 'identity-changed';
  worktree: T['worktree'];
}

export interface CoreArchiveRestoreRecordOutcome<T extends W5LifecycleTypes> {
  /** Absent when no pass ran. */
  decided?: CoreArchiveRestoreRecordDecided<T>;
  /** The list as committed, or as read when nothing was written. */
  worktrees: T['worktree'][];
}

/** `not-found`: no row of that incarnation (removed, never recorded or replaced). */
export interface ArchiveRestoreRemovalOutcome {
  status: 'removed' | 'not-found';
}

// ---------------------------------------------------------------------------
// W6c1 (CAN-4952): archive journal, row removal and cleanup finalization
// records (CAN-3811)
//
// A journal record commits as `internal.worktree.archive.journal` under the
// archive's carried-forward expected revisions when it has them, otherwise on
// its own, before Git removal. The row removal and the tombstone belong to the
// archive's canonical row removal step; a reserved incarnation is still
// removed through W6b's `worktree.create.reservation.remove`. The host keeps
// admission, the destructive lifecycle, the committed-cleanup retry (#5894)
// and its refusals, revision carry-forward, Git and every receipt.
//
// Co-location: these members run inside the destructive step runner's work,
// in the runner's process (`destructive-step-runner.ts`). The journal record
// checks the running lifecycle's row identity under the list lock.
// ---------------------------------------------------------------------------

/** Records or clears a row's compare-before-delete branch deletion guard. */
export type CoreArchiveJournalDecision<T extends W5LifecycleTypes> =
  | {
      kind: 'worktree.archive.journal.record';
      workspaceKind: 'single-repo';
      /** Carries a host repository path. */
      pendingBranchDeletion: T['pendingBranchDeletion'];
    }
  | {
      kind: 'worktree.archive.journal.record';
      workspaceKind: 'multi-repo';
      /** Carries host repository paths. */
      pendingBranchDeletions: T['pendingBranchDeletions'];
    }
  | {
      kind: 'worktree.archive.journal.clear';
      workspaceKind: 'single-repo' | 'multi-repo';
    };

/** Removes the row at the id, whatever its incarnation, applying the order. */
export interface ArchivedWorktreeRowRemovalDecision {
  kind: 'worktree.archive.row.remove';
  remainingWorktreeOrder?: readonly string[];
  /** Applies the order only when the remaining rows still read in this order. */
  expectedRemainingWorktreeOrder?: readonly string[];
}

/** Tombstones an archived incarnation the reserved row removal did not find. */
export interface ArchiveCleanupTombstoneDecision {
  kind: 'worktree.archive.cleanup.tombstone';
  createdAt: string;
}

// ---------------------------------------------------------------------------
// Ports
// ---------------------------------------------------------------------------

/**
 * Applies the W6a1, W6b, W6-0, W6d1, W6e1 and W6c1 decisions. The W6a2 Cowork
 * creation decisions are not members: they stay with the host's record
 * decision port. Each member below W6b declares one general signature; a
 * host may narrow it with overloads, the last of which must stay this one.
 * Core orchestration picks the members it applies (`Pick<…>`).
 */
export interface W5LifecycleDecisionPort<T extends W5LifecycleTypes> {
  // W6a1 (CAN-4815).
  applyWorkspaceAdditionDecision(
    decision: CoreWorkspaceAdditionDecision<T>,
  ): Promise<T['itemsFile']>;
  /** `beforeEffects` marks the write as its step's first potential effect. */
  applyWorkspaceCreationDecision(
    decision: CoreWorkspaceCreationDecision<T>,
    beforeEffects: () => void,
  ): Promise<void>;
  // W6b (CAN-4947).
  applyWorktreeCreationReservation(
    workspaceId: string,
    decision: CoreWorktreeCreationReservationDecision<T>,
    preconditions: WorktreeCreationReservationPreconditions,
  ): Promise<WorktreeCreationReservationOutcome>;
  /** Whether the reserved incarnation was found. */
  applyReservedWorktreeRecord(
    target: ReservedWorktreeTarget,
    decision: CoreWorktreeCreationSetupDecision<T>,
  ): Promise<boolean>;
  /** Whether a row with the id was found; any incarnation is promoted. */
  applyWorktreeSetupRecord(
    target: WorktreeRecordTarget,
    decision: WorktreeCreationPromoteDecision,
  ): Promise<boolean>;
  /** Whether the reserved incarnation was removed. */
  applyReservedWorktreeRemoval(
    target: ReservedWorktreeTarget,
    decision: WorktreeCreationReservationRemovalDecision,
  ): Promise<boolean>;
  // W6-0, W6d1, W6e1, W6c1 (CAN-4098 L6a).
  // W6-0: each under the worktree list lock.
  applyWorktreeRowDecision(
    target: WorktreeRecordTarget,
    decision: CoreWorktreeRowDecision<T>,
  ): Promise<CoreWorktreeRowDecisionOutcome<T>>;
  applyWorktreeListDecision(
    workspaceId: string,
    decision: CoreWorktreeListDecision<T>,
  ): Promise<CoreWorktreeListDecisionOutcome<T>>;
  // W6d1 (CAN-4410).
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
  /** Whether the entry was removed. */
  applyWorkspaceIndexRemoval(
    workspaceId: string,
    decision: CoreWorkspaceIndexRemovalDecision<T>,
  ): Promise<boolean>;
  // W6e1 (CAN-4917).
  applyArchiveRestoreRecordDecision(
    workspaceId: string,
    decision: CoreArchiveRestoreRecordDecision<T>,
  ): Promise<CoreArchiveRestoreRecordOutcome<T>>;
  applyArchiveRestoreRemovalDecision(
    workspaceId: string,
    decision: CoreArchiveRestoreRemovalDecision<T>,
  ): Promise<ArchiveRestoreRemovalOutcome>;
  // W6c1 (CAN-4952): inside the destructive step runner's work, in its process.
  /**
   * Whether a row with the id was found. Refuses a row whose incarnation is
   * not the running lifecycle's (`createdAt`).
   */
  applyArchiveJournalRecord(
    target: WorktreeRecordTarget,
    decision: CoreArchiveJournalDecision<T>,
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

/**
 * The destructive lifecycle journals (W6c1): one validated `lifecycle-journal`
 * record per project or worktree slot (`lifecycleJournalSlotName`), beside
 * copies named by operation id. The host binds the data root.
 */
export interface W5LifecycleJournalPort {
  /** The slot's journal, or null when the slot is empty; unreadable evidence throws. */
  readSlot(
    workspaceId: string,
    worktreeId?: string,
  ): Promise<DestructiveRecoveryRecord | null>;
  /** Durably replaces the journal in the record's slot. */
  save(record: DestructiveRecoveryRecord): Promise<void>;
  /** Reads every journal without following aliases or changing evidence. */
  inspect(): Promise<DestructiveJournalInspection>;
  /**
   * Removes the copy of the stranded record a worktree discard superseded
   * (CAN-5334), once every target is gone; only that worktree's copy.
   */
  retireSuperseded(
    target: WorktreeRecordTarget,
    operationId: string,
  ): Promise<void>;
}
