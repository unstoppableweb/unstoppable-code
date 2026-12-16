import type { WorktreeRecordTarget } from './lifecycle-ports';

/*
 * The W5 lifecycle effect ports (CAN-4098 L6a): the live resources, teardown
 * scripts, archive capture and archive evidence that core orchestration of an
 * archive, deletion or restore drives through its host. The L6 legs that
 * move orchestration into core adopt them, keeping today's order and scope:
 * the worktree discard and finalize drive the live resources (L6b-1), and the
 * single-repo archive the teardown and the capture's teardown members
 * (CAN-4737 D1a). Members are append-only. Host state (captures, plans,
 * manifests, requests) stays opaque to core.
 */

// ---------------------------------------------------------------------------
// Live resources
// ---------------------------------------------------------------------------

/**
 * The live state a worktree removal fences and drains. Its fences are the
 * worktree scope's watcher fences; the project scope's fences stay with
 * workspace deletion, their single caller, until CAN-5020's Cowork deletion
 * edge is fixed (L6b-2).
 */
export interface W5LiveResourcePort {
  /**
   * Runs `work` as one fence holder for the scopes it fences (CAN-4989): its
   * fences, releases and commits share the holder, a release by another holder
   * of the same scope leaves this one's cancellations in place, and nested
   * calls join the enclosing holder. In process only: the holder follows
   * `work`'s async context. A holder that crosses a process is the lease form,
   * {@link W5LiveStateLeasePort}.
   */
  holdFences<T>(work: () => Promise<T>): Promise<T>;
  /**
   * Fences the worktree scope and awaits its watchers' termination. Call the
   * fence members inside `holdFences`: outside it they share the host's one
   * unscoped holder, whose release by any other unscoped caller lifts this
   * fence (CAN-5020).
   */
  fenceWorktree(target: WorktreeRecordTarget): Promise<void>;
  /** Drops this holder's fence; another holder's fence keeps the scope down. */
  releaseWorktreeFence(target: WorktreeRecordTarget): Promise<void>;
  /** Ends the scope's watchers for good after the worktree is gone. */
  commitWorktreeFence(target: WorktreeRecordTarget): Promise<void>;
  /**
   * Stops everything in this process that can write into the worktree:
   * pipelines, shell scripts, agent sessions, then terminals. Every owner is
   * stopped even after one fails; the first failure is rethrown.
   * `onSessionsDestroyed` runs, in process, once the sessions are destroyed
   * and before the terminals are released.
   */
  drainWorktree(
    target: WorktreeRecordTarget,
    options?: { onSessionsDestroyed?: () => void },
  ): Promise<void>;
  /** Drains the worktree's pending telemetry, then purges its observability data. */
  purgeObservability(target: WorktreeRecordTarget): Promise<void>;
}

/**
 * One fence holder held across a process (CAN-9912 D3-2, CAN-10006): the
 * process that owns the live state (Electron main) runs every call with this
 * lease's `holderId` as one holder, as {@link W5LiveResourcePort.holdFences}
 * does in process. Each member resolves only once the owner confirmed it for
 * this holder; an owner that is gone, refused, or did not answer in time
 * rejects with a `W5LiveStateError` and nothing is assumed done.
 */
export interface W5LiveStateLease {
  readonly holderId: string;
  fenceWorktree(target: WorktreeRecordTarget): Promise<void>;
  releaseWorktreeFence(target: WorktreeRecordTarget): Promise<void>;
  commitWorktreeFence(target: WorktreeRecordTarget): Promise<void>;
  /**
   * Stops everything in the owner's process that can write into the worktree,
   * in {@link W5LiveResourcePort.drainWorktree}'s order.
   */
  drainWorktree(target: WorktreeRecordTarget): Promise<void>;
}

/** The lease form of {@link W5LiveResourcePort}'s fences and drain. */
export interface W5LiveStateLeasePort {
  /**
   * Runs `work` with one new lease and ends the holder after it settles. A
   * lease whose owner went away meanwhile refuses every later call: the
   * owner released its fences when it went.
   */
  holdFences<T>(work: (lease: W5LiveStateLease) => Promise<T>): Promise<T>;
}

// ---------------------------------------------------------------------------
// Teardown
// ---------------------------------------------------------------------------

/**
 * The live work a removal or composition stops before its own effects. The
 * flags reproduce today's callers: a removal cancels setup, then stops
 * scripts and hooks unless its worktree is still `git-pending`; a split or
 * combine stops scripts and hooks without cancelling setup.
 */
export interface W5StopLiveWorkRequest extends WorktreeRecordTarget {
  /** Cancel the worktree's automatic setup first. */
  cancelSetup: boolean;
  /** Stop the worktree's running scripts, then its running hooks. */
  stopScriptsAndHooks: boolean;
}

export interface W5TeardownRequest extends WorktreeRecordTarget {
  multiRepo: boolean;
  /** Names the removal in a failure message, such as `Auto Delete`. */
  operation: string;
  /** A failed teardown script becomes a warning instead of a failure. */
  tolerateFailure: boolean;
  /**
   * The id core derives for these runs from the removal's journal: one id per
   * journal operation, and a successor lifecycle after an interruption is a
   * new attempt with a new id (CAN-4737; CAN-10006 carries it over after
   * D2). The host records it; D2 passes it
   * to `worker.script.execute`.
   */
  executionId: string;
}

export type W5TeardownFailureCode = 'TEARDOWN_TIMEOUT' | 'TEARDOWN_FAILED';

/**
 * A configured teardown script failed or timed out. The name stays
 * `AutoArchiveTeardownFailedError`: Auto Delete and the destructive failure
 * context match it by name.
 */
export class W5TeardownFailedError extends Error {
  constructor(
    message: string,
    readonly code: W5TeardownFailureCode = 'TEARDOWN_FAILED',
  ) {
    super(message);
    this.name = 'AutoArchiveTeardownFailedError';
  }
}

/**
 * Stops a worktree's live work and runs its configured teardown scripts.
 *
 * `stopLiveWork` and `runTeardown` are separate members because their callers
 * differ: a removal from the app stops live work and later runs teardown in
 * its archive, a removal that skips teardown only stops, a split or combine
 * stops without cancelling setup, and Auto Delete and a project deletion's
 * archives only run teardown. Open question for the leg that switches a
 * caller: the host's stop covers every run it tracks for the worktree, which
 * may be broader than what a renderer stops today. L6-0 pins today's scope,
 * and that leg keeps it.
 */
export interface W5TeardownPort {
  stopLiveWork(request: W5StopLiveWorkRequest): Promise<void>;
  /**
   * Cancels automatic setup, then runs the configured teardown scripts under
   * the worktree's teardown lease. Fails with {@link W5TeardownFailedError}
   * unless `tolerateFailure`, which returns the failure's message (its last
   * 4000 characters) as a warning instead.
   *
   * The caller already holds the removal's exclusive admission, which the
   * archive's admission takes; without it the host refuses before cancelling
   * setup or running a script. A caller that runs teardown without that
   * admission today takes it when its leg moves it here.
   */
  runTeardown(request: W5TeardownRequest): Promise<{ warnings: string[] }>;
}

// ---------------------------------------------------------------------------
// Archive capture
// ---------------------------------------------------------------------------

/** The archive container a capture builds for one worktree incarnation. */
export interface W5ArchiveContainerTarget extends WorktreeRecordTarget {
  /** The worktree's id, or its old name for a worktree from before UUID ids. */
  containerId: string;
  expectedCreatedAt: string;
}

/** The host state a capture carries, which core passes back but never reads. */
export interface W5ArchiveCaptureTypes {
  readonly beginOptions: unknown;
  /** A started capture's staged state. */
  readonly capture: unknown;
  /** The persisted row, its workspace kind and its checkout. */
  readonly gitCaptureInput: unknown;
  readonly gitCapture: unknown;
  readonly manifest: unknown;
  readonly teardownInput: unknown;
  readonly teardownPlan: unknown;
  /** One repository's checkout removal: its reference repository and paths. */
  readonly checkoutRemoval: unknown;
  /** The quarantined directory to remove. */
  readonly quarantineRemoval: unknown;
  /** The branches to delete, each compared with its recorded tip. */
  readonly branchDeletion: unknown;
  /** One pipeline execution's payload copy. */
  readonly payloadCopy: unknown;
}

/**
 * Captures a worktree into its archive container and removes its checkout,
 * through the host's archive IO utility process where the host has one.
 * Every member is step-free: core wraps each in its own destructive step
 * (`destructive-step-runner.ts`) and runs it inside the runner's work, in the
 * runner's process, since capture reads the running lifecycle. Retry
 * identities stay host-built.
 */
export interface W5ArchiveCapturePort<T extends W5ArchiveCaptureTypes> {
  /** Fences the worktree scope (joining `holdFences`) and stages the container. */
  begin(
    target: W5ArchiveContainerTarget,
    options: T['beginOptions'],
  ): Promise<T['capture']>;
  captureGit(
    target: W5ArchiveContainerTarget,
    input: T['gitCaptureInput'],
  ): Promise<T['gitCapture']>;
  /** Releases only disposable pre-teardown capture state; whether it was released. */
  discardIncompleteCapture(
    target: W5ArchiveContainerTarget,
    options?: { allowMissingWorktree?: boolean },
  ): Promise<boolean>;
  /** Commits the container's manifest, making the archive restorable. */
  commit(manifest: T['manifest']): Promise<void>;
  completeGitCapture(target: W5ArchiveContainerTarget): Promise<void>;
  prepareTeardown(
    target: W5ArchiveContainerTarget,
    input: T['teardownInput'],
  ): Promise<T['teardownPlan']>;
  /** The warnings of a checkout's removal. */
  removeCheckout(
    target: W5ArchiveContainerTarget,
    removal: T['checkoutRemoval'],
  ): Promise<string[]>;
  removeQuarantine(
    target: W5ArchiveContainerTarget,
    removal: T['quarantineRemoval'],
  ): Promise<void>;
  deleteBranches(
    target: W5ArchiveContainerTarget,
    deletion: T['branchDeletion'],
  ): Promise<void>;
  copyPipelinePayload(
    target: W5ArchiveContainerTarget,
    copy: T['payloadCopy'],
  ): Promise<void>;
}

// ---------------------------------------------------------------------------
// Archive evidence
// ---------------------------------------------------------------------------

/** The host's archive manifests and admission reports, opaque to core. */
export interface W5ArchiveEvidenceTypes {
  readonly manifest: unknown;
  readonly removalAdmissionRequest: unknown;
  readonly removalAdmissionResponse: unknown;
}

/** A worktree incarnation; any incarnation when `expectedCreatedAt` is absent. */
export interface W5ArchivedWorktreeTarget extends WorktreeRecordTarget {
  expectedCreatedAt?: string;
}

/**
 * The read-only archive evidence that admits an archive, a deletion or a
 * restore. Unreadable or incomplete archive directories are skipped by the
 * list reads and refused by the strict admissions.
 */
export interface W5ArchiveEvidencePort<T extends W5ArchiveEvidenceTypes> {
  /**
   * Whether a worktree no longer listed was archived before: a retained
   * archive holds the incarnation, or this process deleted it without
   * retention.
   */
  wasArchived(target: W5ArchivedWorktreeTarget): Promise<boolean>;
  /** The source admission an archive or delete runs, for several worktrees. */
  checkWorktreeRemovalAdmission(
    request: T['removalAdmissionRequest'],
  ): Promise<T['removalAdmissionResponse']>;
  /** Whether a worktree a project deletion would archive has an unopenable source. */
  hasWorkspaceWorktreeWithUnavailableSource(
    workspaceId: string,
    kind: 'single-repo' | 'multi-repo',
  ): Promise<boolean>;
  /** Refuses an interrupted legacy archive of the worktree. */
  assertNoLegacyArchiveRecovery(
    target: WorktreeRecordTarget,
    options?: { admitMissingCheckoutCapture?: boolean; readOnly?: boolean },
  ): Promise<void>;
  /** A committed, unexpired archive's manifest; a missing one throws. */
  readManifest(
    workspaceId: string,
    containerId: string,
  ): Promise<T['manifest']>;
  /** Every readable archive's manifest, newest first. */
  listManifests(workspaceId: string): Promise<T['manifest'][]>;
}
