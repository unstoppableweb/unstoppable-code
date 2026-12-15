import type { WorktreeRecordTarget } from './lifecycle-ports';
import type { W5ArchiveCaptureTypes } from './lifecycle-effect-ports';

/*
 * The host side of a worktree archive or delete in core (CAN-4737 D1a, D1b):
 * what `archiveSingleRepoWorktreeInCore` and `archiveMultiRepoWorktreeInCore`
 * read or do that is not an L6a capture effect. Host state (the request, the
 * row, paths, the prepared container, pending branch deletions) stays opaque:
 * core decides on the path-free views the host projects. Members are
 * append-only.
 */

export interface W5WorktreeArchiveHostTypes extends W5ArchiveCaptureTypes {
  /** The host's archive request: commit scope, live services, pins and keys. */
  readonly request: unknown;
  /** The persisted row. */
  readonly row: unknown;
  /** The project's repository, the worktree's checkout and its runtime. */
  readonly context: unknown;
  readonly container: unknown;
  readonly usage: unknown;
  /** A recorded or captured pending branch deletion. */
  readonly pendingDeletion: unknown;
  /** A branch in a reference repository. */
  readonly branchRef: unknown;
  /** The pipeline cleanup's result, which finalize reports. */
  readonly pipelineCleanup: unknown;
}

/** The facts of a persisted row the archive decides on. */
export interface W5ArchiveRowView {
  name: string;
  createdAt: string;
  lastTouchedAt?: string;
  setupPhase?: string;
  branchName?: string;
  hasPendingBranchDeletion: boolean;
}

/** The facts of a prepared archive container. */
export interface W5ArchiveContainerView {
  manifestVersion: number;
  createdAt: string;
  teardownCompleted: boolean;
  /** Each captured repository's branch, for a version 2 manifest. */
  capturedBranchNames: readonly (string | undefined)[];
  /** Each captured repository, for a version 2 manifest (CAN-4737 D1b). */
  capturedRepositories: readonly { repoId: string; branchName?: string }[];
}

export interface W5PendingDeletionView {
  branchName: string;
  expectedTip: string;
  /** Its reference repository is the project's. */
  inProjectRepository: boolean;
}

/** A version 2 teardown plan's removals, as the capture port takes them. */
export interface W5ArchiveTeardownRemovals<
  T extends W5WorktreeArchiveHostTypes,
> {
  alreadyRemoved: boolean;
  /** The single repository's checkout, when the plan has it. */
  checkout?: {
    removal: T['checkoutRemoval'];
    /** Its branch, when it has one. */
    branch?: T['branchRef'];
  };
  quarantine: T['quarantineRemoval'];
  pendingBranches: T['branchDeletion'];
  hasPendingBranches: boolean;
}

export type W5BranchDeleteMode = 'force' | 'merged-only';

export interface W5SetupCancellationRef extends WorktreeRecordTarget {
  createdAt: string;
}

export interface W5WorktreeArchiveHostPort<
  T extends W5WorktreeArchiveHostTypes,
> {
  viewRow(row: T['row']): W5ArchiveRowView;
  /** The typed refusals the host's callers match by class. */
  eligibilityChanged(): Error;
  /** `repoId` names a multi-repo worktree's repository. */
  branchChanged(
    expected: string,
    actual: string | null,
    repoId?: string,
  ): Error;
  normalizeError(error: unknown): Error;
  /** Marks a pending setup for cancellation; `keepBranch` carries a keep. */
  markSetupCancellation(ref: W5SetupCancellationRef, keepBranch: boolean): void;
  abandonSetupCancellation(ref: W5SetupCancellationRef): void;
  /** Diagnostic only. */
  setPhase(phase: 'teardown-script' | 'resource-drain' | 'teardown'): void;
  drainLiveState(request: T['request']): Promise<void>;
  /**
   * Reads the project and decides retention, then prepares the container.
   * Refuses a project without a repository, or not the requested one.
   */
  prepare(
    request: T['request'],
    row: T['row'] | null,
  ): Promise<{
    context: T['context'];
    worktreeMissing: boolean;
    container?: { handle: T['container']; view: W5ArchiveContainerView };
  }>;
  cancelWatcherScope(target: WorktreeRecordTarget): Promise<void>;
  releaseWatcherFence(target: WorktreeRecordTarget): Promise<void>;
  /** Logs a failure and answers null. */
  captureDeletionUsage(
    target: WorktreeRecordTarget,
    context: T['context'],
  ): Promise<T['usage'] | null>;
  recordDeletionUsage(
    target: WorktreeRecordTarget,
    usage: T['usage'],
    createdAt: string | undefined,
  ): void;
  /** Runs `work` under a retained archive's writer verification. */
  verifyWriters<R>(
    context: T['context'],
    container: T['container'] | undefined,
    work: () => Promise<R>,
  ): Promise<R>;
  deleteBranchOnArchive(): Promise<boolean>;
  finishRetainedRecovery(container: T['container']): Promise<string[]>;
  assertAutoArchiveBranches(
    context: T['context'],
    container: T['container'],
  ): Promise<void>;
  teardownInput(
    request: T['request'],
    container: T['container'],
    options: {
      deleteBranches: boolean | undefined;
      branchDeletionMode: W5BranchDeleteMode | undefined;
      verifyCapturedBranches: boolean;
    },
  ): T['teardownInput'];
  teardownRemovals(plan: T['teardownPlan']): W5ArchiveTeardownRemovals<T>;
  /** A row's recorded pending deletion; null when invalid or unavailable. */
  readPendingDeletion(
    row: T['row'] | null,
    context: T['context'],
  ): Promise<{
    handle: T['pendingDeletion'];
    view: W5PendingDeletionView;
  } | null>;
  /** Whether the row's pending deletion journal was cleared. */
  clearPendingDeletion(request: T['request']): Promise<boolean>;
  /** `HEAD` when detached; null when the checkout is gone or unreadable. */
  currentBranch(context: T['context']): Promise<string | null>;
  branchTip(
    context: T['context'],
    pending: T['pendingDeletion'] | undefined,
    branchName: string,
  ): Promise<string>;
  /** Persists the branch's archived tip; null when it could not be. */
  recordPendingDeletion(
    request: T['request'],
    context: T['context'],
    branchName: string,
    expectedTip: string,
  ): Promise<{
    handle: T['pendingDeletion'];
    view: W5PendingDeletionView;
  } | null>;
  removeCheckout(
    context: T['context'],
    target: WorktreeRecordTarget,
  ): Promise<string[]>;
  projectBranch(context: T['context'], branchName: string): T['branchRef'];
  branchExists(branch: T['branchRef']): Promise<boolean>;
  deleteBranchRef(
    branch: T['branchRef'],
    mode: W5BranchDeleteMode,
  ): Promise<void>;
  pendingBranchExists(pending: T['pendingDeletion']): Promise<boolean>;
  /** Deletes the branch only while it is still at its recorded tip. */
  deleteBranchIfMatches(pending: T['pendingDeletion']): Promise<void>;
  withCapturedKeys<R>(
    request: T['request'],
    work: () => Promise<R>,
  ): Promise<R>;
  cleanupPipelines(
    request: T['request'],
    context: T['context'],
    container: T['container'] | undefined,
  ): Promise<T['pipelineCleanup']>;
  cleanupTurnDiffs(
    target: WorktreeRecordTarget,
    context: T['context'],
  ): Promise<void>;
  /** The existing finalize: row removal, sidecars, broadcasts and results. */
  finalize(input: {
    request: T['request'];
    row: T['row'] | null;
    setupRef: W5SetupCancellationRef | undefined;
    container: T['container'] | undefined;
    pipelineCleanup: PromiseSettledResult<T['pipelineCleanup']>;
    turnDiffCleanup: PromiseSettledResult<void>;
    teardownWarnings: string[];
  }): Promise<W5ArchiveFinalized>;
}

export interface W5ArchiveFinalized {
  warnings: string[];
  removedTemporaryWorkspaceId?: string;
  removedTemporaryWorkspaceName?: string;
}

/** The members a multi-repo archive shares with a single-repo one. */
export type W5ArchiveSharedHostPort<T extends W5WorktreeArchiveHostTypes> =
  Pick<
    W5WorktreeArchiveHostPort<T>,
    | 'viewRow'
    | 'eligibilityChanged'
    | 'branchChanged'
    | 'normalizeError'
    | 'markSetupCancellation'
    | 'abandonSetupCancellation'
    | 'setPhase'
    | 'drainLiveState'
    | 'prepare'
    | 'cancelWatcherScope'
    | 'releaseWatcherFence'
    | 'captureDeletionUsage'
    | 'recordDeletionUsage'
    | 'verifyWriters'
    | 'deleteBranchOnArchive'
    | 'finishRetainedRecovery'
    | 'assertAutoArchiveBranches'
    | 'branchExists'
    | 'deleteBranchRef'
    | 'withCapturedKeys'
    | 'cleanupPipelines'
    | 'finalize'
  >;

export interface W5MultiRepoArchiveHostTypes extends W5WorktreeArchiveHostTypes {
  /** A checkout in the worktree: a member's, or the workspace root's. */
  readonly checkout: unknown;
  /** A folder under `repos/` that no configured member owns. */
  readonly staleTarget: unknown;
  /** A repository whose turn diff refs name this worktree. */
  readonly turnDiffRepo: unknown;
}

/** A recorded or captured pending deletion of one repository's branch. */
export interface W5RepoPendingDeletionView {
  repoId: string;
  branchName: string;
}

/** The checkouts of a worktree without a version 2 container. */
export interface W5MultiRepoLegacyLayout<
  T extends W5MultiRepoArchiveHostTypes,
> {
  /** Members sharing a repository share one checkout and branch. */
  groups: {
    /** The owner member's checkout: its repository holds the branch. */
    owner: T['checkout'];
    /** In config order; the owner is first. */
    members: {
      repoId: string;
      checkout: T['checkout'];
      /** The row's included repositories leave this member out. */
      outOfScope: boolean;
    }[];
  }[];
  /** The workspace root's checkout, for a project with a source repository. */
  root?: T['checkout'];
  hasPendingDeletions: boolean;
}

/** A version 2 multi-repo teardown plan's removals. */
export interface W5MultiRepoTeardownRemovals<
  T extends W5MultiRepoArchiveHostTypes,
> extends Omit<W5ArchiveTeardownRemovals<T>, 'checkout'> {
  /** In the plan's order. */
  targets: { repoId: string; removal: T['checkoutRemoval'] }[];
}

export interface W5MultiRepoArchiveHostPort<
  T extends W5MultiRepoArchiveHostTypes,
> extends W5ArchiveSharedHostPort<T> {
  turnDiffRepos(
    target: WorktreeRecordTarget,
    context: T['context'],
  ): Promise<readonly T['turnDiffRepo'][]>;
  cleanupTurnDiffRepo(
    target: WorktreeRecordTarget,
    repo: T['turnDiffRepo'],
  ): Promise<void>;
  teardownInput(
    request: T['request'],
    context: T['context'],
    container: T['container'],
    options: {
      deleteBranches: boolean | undefined;
      branchDeletionMode: W5BranchDeleteMode | undefined;
      verifyCapturedBranches: boolean;
    },
  ): T['teardownInput'];
  teardownRemovals(plan: T['teardownPlan']): W5MultiRepoTeardownRemovals<T>;
  legacyLayout(
    target: WorktreeRecordTarget,
    context: T['context'],
    row: T['row'] | null,
  ): W5MultiRepoLegacyLayout<T>;
  /** The row's recorded pending deletions that are well formed. */
  readPendingDeletions(row: T['row'] | null): Promise<
    {
      handle: T['pendingDeletion'];
      view: W5RepoPendingDeletionView;
    }[]
  >;
  /** Whether a recorded deletion's repository is still the configured one. */
  pendingDeletionRepository(
    context: T['context'],
    pending: T['pendingDeletion'],
  ): Promise<'matches' | 'unconfigured' | 'replaced'>;
  /** Whether a recorded deletion is still in the checkout's repository. */
  recordedRepositoryMatches(
    pending: T['pendingDeletion'],
    checkout: T['checkout'],
  ): Promise<boolean>;
  /** The checkout's branch and its tip, as a pending deletion to record. */
  capturePendingDeletion(
    checkout: T['checkout'],
    branchName: string,
  ): Promise<{ handle: T['pendingDeletion']; view: W5RepoPendingDeletionView }>;
  /** Whether the pending deletions were persisted on the row. */
  recordPendingDeletions(
    request: T['request'],
    pending: T['pendingDeletion'][],
  ): Promise<boolean>;
  /** Whether the row's pending deletions journal was cleared. */
  clearPendingDeletions(request: T['request']): Promise<boolean>;
  /** Deletes each branch only while it is still at its recorded tip. */
  deletePendingDeletions(
    pending: readonly T['pendingDeletion'][],
  ): Promise<void>;
  /** `HEAD` when detached; null when the checkout is gone or unreadable. */
  checkoutBranch(checkout: T['checkout']): Promise<string | null>;
  checkoutAbsent(checkout: T['checkout']): Promise<boolean>;
  removeCheckoutAt(checkout: T['checkout']): Promise<string[]>;
  branchAt(checkout: T['checkout'], branchName: string): T['branchRef'];
  listStaleTargets(context: T['context']): Promise<
    {
      handle: T['staleTarget'];
      view: { linkedWorktree: boolean };
    }[]
  >;
  removeStaleTarget(stale: T['staleTarget']): Promise<string[]>;
  /** With no warning so far, a Windows host removes it without a warning. */
  removeTopLevelDirectory(
    target: WorktreeRecordTarget,
    context: T['context'],
    quiet: boolean,
  ): Promise<string[]>;
}
