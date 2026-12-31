import type { WorktreeRecordTarget } from './lifecycle-ports';
import type { W5ArchiveCaptureTypes } from './lifecycle-effect-ports';

export interface W5WorktreeArchiveHostTypes extends W5ArchiveCaptureTypes {
  readonly request: unknown;
  readonly row: unknown;
  readonly context: unknown;
  readonly container: unknown;
  readonly usage: unknown;
  readonly pendingDeletion: unknown;
  readonly branchRef: unknown;
  readonly pipelineCleanup: unknown;
}

export interface W5ArchiveRowView {
  name: string;
  createdAt: string;
  lastTouchedAt?: string;
  setupPhase?: string;
  branchName?: string;
  hasPendingBranchDeletion: boolean;
}

export interface W5ArchiveContainerView {
  manifestVersion: number;
  createdAt: string;
  teardownCompleted: boolean;
  capturedBranchNames: readonly (string | undefined)[];
  capturedRepositories: readonly { repoId: string; branchName?: string }[];
}

export interface W5PendingDeletionView {
  branchName: string;
  expectedTip: string;
  inProjectRepository: boolean;
}

export interface W5ArchiveTeardownRemovals<
  T extends W5WorktreeArchiveHostTypes,
> {
  alreadyRemoved: boolean;
  checkout?: {
    removal: T['checkoutRemoval'];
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
  eligibilityChanged(): Error;
  branchChanged(
    expected: string,
    actual: string | null,
    repoId?: string,
  ): Error;
  normalizeError(error: unknown): Error;
  markSetupCancellation(ref: W5SetupCancellationRef, keepBranch: boolean): void;
  abandonSetupCancellation(ref: W5SetupCancellationRef): void;
  setPhase(phase: 'teardown-script' | 'resource-drain' | 'teardown'): void;
  drainLiveState(request: T['request']): Promise<void>;
  prepare(
    request: T['request'],
    row: T['row'] | null,
  ): Promise<{
    context: T['context'];
    container?: { handle: T['container']; view: W5ArchiveContainerView };
  }>;
  cancelWatcherScope(target: WorktreeRecordTarget): Promise<void>;
  releaseWatcherFence(
    target: WorktreeRecordTarget,
    options?: { retryOnFailure: true },
  ): Promise<void>;
  captureDeletionUsage(
    target: WorktreeRecordTarget,
    context: T['context'],
  ): Promise<T['usage'] | null>;
  recordDeletionUsage(
    target: WorktreeRecordTarget,
    usage: T['usage'],
    createdAt: string | undefined,
  ): void;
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
  readPendingDeletion(
    row: T['row'] | null,
    context: T['context'],
  ): Promise<{
    handle: T['pendingDeletion'];
    view: W5PendingDeletionView;
  } | null>;
  clearPendingDeletion(request: T['request']): Promise<boolean>;
  currentBranch(context: T['context']): Promise<string | null>;
  branchTip(
    context: T['context'],
    pending: T['pendingDeletion'] | undefined,
    branchName: string,
  ): Promise<string>;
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
  readonly checkout: unknown;
  readonly staleTarget: unknown;
  readonly turnDiffRepo: unknown;
}

export interface W5RepoPendingDeletionView {
  repoId: string;
  branchName: string;
}

export interface W5MultiRepoLegacyLayout<
  T extends W5MultiRepoArchiveHostTypes,
> {
  groups: {
    owner: T['checkout'];
    members: {
      repoId: string;
      checkout: T['checkout'];
      outOfScope: boolean;
    }[];
  }[];
  root?: T['checkout'];
  hasPendingDeletions: boolean;
}

export interface W5MultiRepoTeardownRemovals<
  T extends W5MultiRepoArchiveHostTypes,
> extends Omit<W5ArchiveTeardownRemovals<T>, 'checkout'> {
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
  readPendingDeletions(row: T['row'] | null): Promise<
    {
      handle: T['pendingDeletion'];
      view: W5RepoPendingDeletionView;
    }[]
  >;
  pendingDeletionRepository(
    context: T['context'],
    pending: T['pendingDeletion'],
  ): Promise<'matches' | 'unconfigured' | 'replaced'>;
  recordedRepositoryMatches(
    pending: T['pendingDeletion'],
    checkout: T['checkout'],
  ): Promise<boolean>;
  capturePendingDeletion(
    checkout: T['checkout'],
    branchName: string,
  ): Promise<{ handle: T['pendingDeletion']; view: W5RepoPendingDeletionView }>;
  recordPendingDeletions(
    request: T['request'],
    pending: T['pendingDeletion'][],
  ): Promise<boolean>;
  clearPendingDeletions(request: T['request']): Promise<boolean>;
  deletePendingDeletions(
    pending: readonly T['pendingDeletion'][],
  ): Promise<void>;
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
  removeTopLevelDirectory(
    target: WorktreeRecordTarget,
    context: T['context'],
    quiet: boolean,
  ): Promise<string[]>;
}
