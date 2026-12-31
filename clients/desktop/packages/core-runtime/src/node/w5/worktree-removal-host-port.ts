import type {
  WorktreeDiscardDescription,
  WorktreeDiscardGitCleanup,
  WorktreeDiscardRefusal,
  WorktreeDiscardRetry,
  WorktreeDiscardSource,
  WorktreeDiscardTargetKind,
} from '@canopy/protocol/remote-control/shell';
import type { DestructiveRecoveryRecord } from '@canopy/protocol/remote-control/shell/lifecycle-journal';
import type { WorktreeRecordTarget } from './lifecycle-ports';

/*
 * The worktree removal host port (CAN-4098 L6b-1): the step bodies a worktree
 * discard runs, grouped by step, which core orchestration calls in order. Core
 * owns the order, every refusal decision, every journal step, every fence and
 * the canonical row removal; a member only does its step's host work. Members
 * take ids and core types; the host resolves its paths inside the member, and
 * host state (plans, archives, attention) stays opaque to core. Members are
 * append-only: the archive orchestration appends its own.
 */

/** The host state a removal carries, which core passes back but never reads. */
export interface W5WorktreeRemovalHostTypes {
  /** A discard's plan: its targets, sources and paths. */
  readonly discardPlan: unknown;
  /** A retained archive's discard plan (CAN-5338). */
  readonly retainedArchive: unknown;
  /** The Auto Delete attention a removal observed before it started. */
  readonly attention: unknown;
  /** A repository whose persisted turn diff refs the removal cleans up. */
  readonly turnDiffRepo: unknown;
  /** The host's state for the removal's finalize. */
  readonly finalizeContext: unknown;
}

/**
 * What core reads of a discard's plan. Everything here is path-free; the
 * superseded and resumed journals pass to the step runner untouched, and core
 * reads only their operation id and step phases, states and errors.
 */
export interface W5DiscardPlanView {
  createdAt: string;
  hasRow: boolean;
  capturedKeys: { storageKey: string; checkoutName: string };
  /** Where this worktree's archive artifacts sit. */
  containerId: string;
  /** Each confirmed target's kind, in the plan's order. */
  targets: readonly WorktreeDiscardTargetKind[];
  /** Each included source's repository and state, in the plan's order. */
  sources: readonly {
    repoId: string;
    state: WorktreeDiscardSource['state'];
  }[];
  /** The stranded record a fresh discard supersedes. */
  supersede?: DestructiveRecoveryRecord;
  /** The interrupted discard a retry resumes. */
  resume?: DestructiveRecoveryRecord;
  /** The operation id of the stranded record this discard supersedes. */
  supersedes?: string;
}

/** A discard's description, with its plan or retained archive when it has one. */
export interface W5DiscardInspection<T extends W5WorktreeRemovalHostTypes> {
  description: WorktreeDiscardDescription;
  plan?: { view: W5DiscardPlanView; ref: T['discardPlan'] };
  retained?: T['retainedArchive'];
}

/** One repository's Git metadata cleanup. */
export interface W5DiscardGitCleanupResult {
  repoId: string;
  /** The host's outcome name, journaled in the step phase. */
  outcome: string;
  error?: string;
}

export interface W5RetainedArchiveDiscardOutcome {
  removed: WorktreeDiscardTargetKind[];
  gitCleanup: WorktreeDiscardGitCleanup[];
  warnings: string[];
}

export interface W5WorktreeRemovalHostPort<
  T extends W5WorktreeRemovalHostTypes,
> {
  // -------------------------------------------------------------------------
  // Describe and admission
  // -------------------------------------------------------------------------

  /** The workspace's Auto Delete attention, read before a discard; none when unreadable. */
  captureAttention(workspaceId: string): Promise<T['attention']>;
  /** Resolves the attention a finished discard settles; a failure is only logged. */
  resolveAttention(
    target: WorktreeRecordTarget,
    createdAt: string,
    observed: T['attention'],
  ): Promise<void>;
  /** Read-only; the confirmation in its description binds this plan. */
  inspectDiscard(
    target: WorktreeRecordTarget,
    options: { retainedArchives?: boolean },
  ): Promise<W5DiscardInspection<T>>;
  /**
   * The split, live-delegate and background-work safeguards archive applies.
   * Core refuses as `busy` when this reports one.
   */
  checkDiscardAdmission(target: WorktreeRecordTarget): 'busy' | null;
  /** The description a refusal returns, with its confirmation recomputed. */
  refusedDescription(
    description: WorktreeDiscardDescription,
    reason: WorktreeDiscardRefusal,
    retry?: WorktreeDiscardRetry,
  ): WorktreeDiscardDescription;
  /** A quarantine's Git state against the archive's recorded snapshots. */
  verifyQuarantineSnapshots(
    target: WorktreeRecordTarget,
    plan: T['discardPlan'],
  ): Promise<'match' | 'mismatch' | 'error'>;

  // -------------------------------------------------------------------------
  // Discard effects
  // -------------------------------------------------------------------------

  /** The paths the discard journal owns: its targets plus the protected paths. */
  discardOwnedPaths(
    plan: T['discardPlan'],
  ): DestructiveRecoveryRecord['ownedPaths'];
  /**
   * The row's `createdAt`, or null once the row is gone; an unreadable list
   * refuses as `recovery-required`.
   */
  readRowCreatedAt(target: WorktreeRecordTarget): Promise<string | null>;
  /** Removes the plan's target at `index` (see {@link W5DiscardPlanView}). */
  removeDiscardTarget(
    target: WorktreeRecordTarget,
    plan: T['discardPlan'],
    index: number,
  ): Promise<void>;
  /** Git's own entries and snapshot refs for the removed paths; best effort. */
  cleanUpDiscardGitMetadata(
    target: WorktreeRecordTarget,
    plan: T['discardPlan'],
  ): Promise<W5DiscardGitCleanupResult[]>;
  /** What each cleanup result reports: a warning, and its public status. */
  describeGitCleanup(result: W5DiscardGitCleanupResult): {
    warning: string | null;
    status: WorktreeDiscardGitCleanup['status'];
  };
  /** Whether a retained archive's manifest was committed since describe. */
  retainedManifestExists(
    target: WorktreeRecordTarget,
    containerId: string,
  ): Promise<boolean>;

  // -------------------------------------------------------------------------
  // Locks
  // -------------------------------------------------------------------------

  withWorkspaceArchiveLock<R>(
    workspaceId: string,
    work: () => Promise<R>,
  ): Promise<R>;
  withContainerOperationLock<R>(
    target: WorktreeRecordTarget,
    work: () => Promise<R>,
  ): Promise<R>;

  // -------------------------------------------------------------------------
  // Retained archive (CAN-5338)
  // -------------------------------------------------------------------------

  discardRetainedArchive(
    retained: T['retainedArchive'],
  ): Promise<W5RetainedArchiveDiscardOutcome>;
  notifyRetainedArchiveDeleted(retained: T['retainedArchive']): void;
  /** A temporary workspace left without worktrees or archives, or null. */
  retryTemporaryWorkspaceDeletion(
    workspaceId: string,
  ): Promise<{ id: string; name: string } | null>;

  // -------------------------------------------------------------------------
  // Discard tail
  // -------------------------------------------------------------------------

  /** Names the removal's phase in its diagnostics. */
  setPhase(phase: 'resource-drain' | 'teardown'): void;
  /** Cancels the worktree's automatic setup for the rest of the removal. */
  markSetupCancellation(target: WorktreeRecordTarget, createdAt: string): void;
  /** Consumes the setup cancellation, then rethrows `error` as the host reports it. */
  failRemoval(
    target: WorktreeRecordTarget,
    createdAt: string,
    error: unknown,
  ): never;
  /** Runs `work` with the plan's captured storage keys. */
  withCapturedKeys<R>(
    plan: T['discardPlan'],
    work: () => Promise<R>,
  ): Promise<R>;
  /** Verifies, where the host does, that no process still writes into the removed checkout. */
  withRemovalVerification<R>(
    target: WorktreeRecordTarget,
    work: () => Promise<R>,
  ): Promise<R>;
  cleanupPipelines(target: WorktreeRecordTarget): Promise<{
    readonly warnings: readonly string[];
    readonly failedRelocationIds: readonly string[];
  }>;
  /** The available sources whose persisted turn diff refs the discard cleans up. */
  turnDiffRepos(plan: T['discardPlan']): T['turnDiffRepo'][];
  cleanupTurnDiffRefs(
    target: WorktreeRecordTarget,
    repo: T['turnDiffRepo'],
  ): Promise<void>;
  /** The finalize state of a discard: live services, its row and keys, its commit scope. */
  discardFinalizeContext(
    target: WorktreeRecordTarget,
    plan: T['discardPlan'],
  ): T['finalizeContext'];
}
