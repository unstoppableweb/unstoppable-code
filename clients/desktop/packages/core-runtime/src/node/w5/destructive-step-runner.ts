import type {
  ArchiveTrigger,
  DestructiveRecoveryRecord,
} from '@canopy/protocol/remote-control/shell/lifecycle-journal';

/*
 * The W5 destructive step runner port (CAN-4098 L6a): how core orchestration
 * of an archive, deletion or restore journals its effects. The runner opens a
 * destructive lifecycle, whose journal (`W5LifecycleJournalPort`) records each
 * step's intent before its effect and its completion after it, and hands the
 * work a steps handle bound to that lifecycle.
 *
 * Co-location contract: the runner, the W6c1 decision members of
 * `W5LifecycleDecisionPort` and the archive capture port
 * (`lifecycle-effect-ports.ts`) are one unit. Steps take closures, and the
 * W6c1 members and capture read the running lifecycle, so all three run in
 * the runner's process, inside `run`'s work. Which process hosts that unit is
 * CAN-4737's decision; nothing here names how the host tracks the lifecycle.
 */

/**
 * Every step phase a lifecycle may record, each classified by the host's
 * resume rules for a project deletion's child archives (CAN-4993, CAN-5011).
 */
export const W5_DESTRUCTIVE_STEP_PHASES = [
  'teardown-script',
  'live-state-teardown',
  'retained-payload-capture',
  'git-capture',
  'provider-capture',
  'checkout-quarantine',
  'git-worktree-removal',
  'quarantine-directory-removal',
  'branch-deletion',
  'branch-delete-ref',
  'file-quarantine',
  'retained-git-cleanup',
  'pipeline-cleanup',
  'turn-diff-cleanup',
  'retained-manifest-commit',
  'git-capture-completion',
  'sidecar-cleanup',
  'compatibility-symlinks',
  'canonical-row-removal',
  'browser-retirement',
  'deferred-browser-retirement',
  'watcher-commit',
  'temporary-workspace-cleanup',
  'checkout-removal',
  'directory-removal',
  'git-worktree-unregister',
  'checkout-directory-removal',
  'checkout-native-removal',
  'session-teardown',
  'cowork-deletion',
  'cowork-summaries-removal',
  'workspace-directory-removal',
  'workspace-non-w5-children-removal',
  'managed-repository-removal',
  'canonical-index-removal',
  'archived-git-refs',
  'archive-recovery-holds',
  'chat-search-rows',
] as const;

export type W5DestructiveStepPhase =
  (typeof W5_DESTRUCTIVE_STEP_PHASES)[number];

/**
 * A step's phase; the sidecar cleanup names its own best-effort steps, and a
 * worktree discard's own steps (CAN-5334) are never resumable children.
 */
export type W5DestructivePhase =
  | W5DestructiveStepPhase
  | `sidecar:${string}`
  | `discard:${string}`;

export interface W5DestructiveStepOptions {
  /** A failure is recorded on the step without failing the lifecycle. */
  bestEffort?: boolean;
  /**
   * The work runs scripts and leaves no app state to recover: as the first
   * step of a standalone archive or delete, or of a step-free child, its
   * failure withdraws the journal.
   */
  stepFreeAsFirstChildStep?: boolean;
  /** Diagnostic only; never changes best-effort completion semantics. */
  error?: string;
  /** Names the step's script runs, recorded on the step (CAN-4737). */
  executionId?: string;
}

/**
 * What opens a destructive lifecycle. Storage keys come from
 * `worktree-storage-keys`; admission names no host path.
 */
export interface W5DestructiveLifecycleAdmission<R> {
  operation: DestructiveRecoveryRecord['operation'];
  trigger?: ArchiveTrigger;
  workspaceId: string;
  worktreeId?: string;
  /** The incarnation; required for a worktree unless `allowMissingRow`. */
  createdAt?: string;
  capturedKeys?: { storageKey: string; checkoutName: string };
  /** An internal needs-repair rollback may have removed the row on purpose. */
  allowMissingRow?: boolean;
  /** The caller verified the retained manifest for this incarnation. */
  resumeArchiveCleanup?: boolean;
  /** The verified committed manifest format; the host defaults to 2. */
  archiveManifestVersion?: 2 | 3;
  /** Authoritative row read; null after canonical removal, never a replacement. */
  readCreatedAt?: () => Promise<string | null>;
  /** Marks a keyed attempt's first potential effect. */
  beforeEffects?: () => void;
  /** What a completed journal stores as its outcome; the result by default. */
  projectOutcome?: (result: R) => unknown;
  /** Replays a completed journal's outcome instead of running the work again. */
  replay?: (outcome: unknown) => R;
}

/**
 * The steps of one running lifecycle. Bound to the lifecycle `run` opened:
 * a member used inside another lifecycle (a nested child's work) or after
 * `run` settles is refused as recovery-required, never journaled elsewhere.
 * Each member records intent before its closure and completion after it.
 */
export interface W5DestructiveSteps {
  step<T>(
    phase: W5DestructivePhase,
    work: () => Promise<T>,
    options?: W5DestructiveStepOptions,
  ): Promise<T>;
  /** A step whose completion marks the canonical row removed. */
  canonicalRemoval<T>(
    phase: W5DestructivePhase,
    work: () => Promise<T>,
  ): Promise<T>;
  /**
   * A best-effort cleanup after the owner commit: a failure keeps its
   * warning, marks the lifecycle's cleanup required and is rethrown.
   */
  cleanup<T>(phase: W5DestructivePhase, work: () => Promise<T>): Promise<T>;
  /**
   * A step whose work keeps its own journal, which a redo resumes. While every
   * earlier step is step-free, its failure withdraws this lifecycle's journal.
   */
  resumable<T>(phase: W5DestructivePhase, work: () => Promise<T>): Promise<T>;
  /**
   * Runs nested lifecycles, such as a project deletion's worktree archives,
   * before this lifecycle's own effects; their failure withdraws this
   * lifecycle's journal and is step-free.
   */
  stepFreeChildren<T>(work: () => Promise<T>): Promise<T>;
  markCleanupRequired(): void;
  /** The running lifecycle's journal id; undefined outside a lifecycle. */
  operationId(): string | undefined;
  /**
   * A typed capture refusal before checkout teardown: keeps the pending
   * `git-capture` step's evidence and the files-only path.
   */
  acknowledgeCaptureRefusal(): void;
}

/**
 * What opens a user-confirmed worktree discard (CAN-5334). The caller verified
 * every target first, so nothing is withdrawn: a failure leaves the journal
 * recovery-required, and an explicit retry passes it back as `resume`.
 */
export interface W5DiscardLifecycleAdmission<R> {
  workspaceId: string;
  worktreeId: string;
  createdAt: string;
  /** The stranded record this discard replaces; copied aside before the claim. */
  supersede?: DestructiveRecoveryRecord;
  /** This discard's own unfinished journal, for a retry. */
  resume?: DestructiveRecoveryRecord;
  /** The confirmed targets plus the protected paths (`identity: null` must stay absent). */
  ownedPaths: DestructiveRecoveryRecord['ownedPaths'];
  /** Keys captured from the row at admission; a resume keeps its journal's. */
  capturedKeys?: { storageKey: string; checkoutName: string };
  /** Authoritative row read; null once the row is removed. */
  readCreatedAt: () => Promise<string | null>;
  /** What the completed journal stores as its outcome. */
  projectOutcome: (result: R) => unknown;
}

/**
 * Runs core orchestration's destructive work under a journaled lifecycle,
 * in process by contract (see the co-location contract above).
 */
export interface W5DestructiveStepRunner {
  /**
   * Admits and opens the lifecycle, then runs `work`; a completed journal of
   * the same incarnation replays instead when `replay` is given. A failure
   * leaves the journal recovery-required unless it is step-free.
   */
  run<R>(
    admission: W5DestructiveLifecycleAdmission<R>,
    work: (steps: W5DestructiveSteps) => Promise<R>,
  ): Promise<R>;
  /**
   * Opens a worktree discard's lifecycle (CAN-5334) under the worktree
   * deletion envelope, then runs `work` with steps bound to it.
   */
  runDiscard<R>(
    admission: W5DiscardLifecycleAdmission<R>,
    work: (steps: W5DestructiveSteps) => Promise<R>,
  ): Promise<R>;
  /** A failure that left its lifecycle without a journal (CAN-4993, CAN-5011). */
  isStepFreeFailure(error: unknown): boolean;
}

/** The journal reads that admit a destructive lifecycle. */
export interface W5DestructiveAdmissionPort {
  /**
   * Refuses while an unfinished journal of the project or worktree requires
   * recovery; a resumable archive of the same worktree is admitted.
   */
  assertNoRecovery(
    workspaceId: string,
    worktreeId?: string,
    includeCleanup?: boolean,
  ): Promise<void>;
  /** A completed archive of the worktree (and incarnation, when given), or null. */
  findCompletedArchive(
    workspaceId: string,
    worktreeId: string,
    createdAt?: string,
  ): Promise<DestructiveRecoveryRecord | null>;
}
