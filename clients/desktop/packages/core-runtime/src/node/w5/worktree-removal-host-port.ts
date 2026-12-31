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

export interface W5WorktreeRemovalHostTypes {
  readonly discardPlan: unknown;
  readonly retainedArchive: unknown;
  readonly attention: unknown;
  readonly turnDiffRepo: unknown;
  readonly finalizeContext: unknown;
}

export interface W5DiscardPlanView {
  createdAt: string;
  hasRow: boolean;
  capturedKeys: { storageKey: string; checkoutName: string };
  containerId: string;
  targets: readonly WorktreeDiscardTargetKind[];
  sources: readonly {
    repoId: string;
    state: WorktreeDiscardSource['state'];
  }[];
  supersede?: DestructiveRecoveryRecord;
  resume?: DestructiveRecoveryRecord;
  supersedes?: string;
}

export interface W5DiscardInspection<T extends W5WorktreeRemovalHostTypes> {
  description: WorktreeDiscardDescription;
  plan?: { view: W5DiscardPlanView; ref: T['discardPlan'] };
  retained?: T['retainedArchive'];
}

export interface W5DiscardGitCleanupResult {
  repoId: string;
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
  captureAttention(workspaceId: string): Promise<T['attention']>;
  resolveAttention(
    target: WorktreeRecordTarget,
    createdAt: string,
    observed: T['attention'],
  ): Promise<void>;
  inspectDiscard(
    target: WorktreeRecordTarget,
    options: { retainedArchives?: boolean },
  ): Promise<W5DiscardInspection<T>>;
  checkDiscardAdmission(target: WorktreeRecordTarget): 'busy' | null;
  refusedDescription(
    description: WorktreeDiscardDescription,
    reason: WorktreeDiscardRefusal,
    retry?: WorktreeDiscardRetry,
  ): WorktreeDiscardDescription;
  verifyQuarantineSnapshots(
    target: WorktreeRecordTarget,
    plan: T['discardPlan'],
  ): Promise<'match' | 'mismatch' | 'error'>;

  discardOwnedPaths(
    plan: T['discardPlan'],
  ): DestructiveRecoveryRecord['ownedPaths'];
  readRowCreatedAt(target: WorktreeRecordTarget): Promise<string | null>;
  removeDiscardTarget(
    target: WorktreeRecordTarget,
    plan: T['discardPlan'],
    index: number,
  ): Promise<void>;
  cleanUpDiscardGitMetadata(
    target: WorktreeRecordTarget,
    plan: T['discardPlan'],
  ): Promise<W5DiscardGitCleanupResult[]>;
  describeGitCleanup(result: W5DiscardGitCleanupResult): {
    warning: string | null;
    status: WorktreeDiscardGitCleanup['status'];
  };
  retainedManifestExists(
    target: WorktreeRecordTarget,
    containerId: string,
  ): Promise<boolean>;

  withWorkspaceArchiveLock<R>(
    workspaceId: string,
    work: () => Promise<R>,
  ): Promise<R>;
  withContainerOperationLock<R>(
    target: WorktreeRecordTarget,
    work: () => Promise<R>,
  ): Promise<R>;

  discardRetainedArchive(
    retained: T['retainedArchive'],
  ): Promise<W5RetainedArchiveDiscardOutcome>;
  notifyRetainedArchiveDeleted(retained: T['retainedArchive']): void;
  retryTemporaryWorkspaceDeletion(
    workspaceId: string,
  ): Promise<{ id: string; name: string } | null>;

  setPhase(phase: 'resource-drain' | 'teardown'): void;
  markSetupCancellation(target: WorktreeRecordTarget, createdAt: string): void;
  failRemoval(
    target: WorktreeRecordTarget,
    createdAt: string,
    error: unknown,
  ): never;
  withCapturedKeys<R>(
    plan: T['discardPlan'],
    work: () => Promise<R>,
  ): Promise<R>;
  withRemovalVerification<R>(
    target: WorktreeRecordTarget,
    work: () => Promise<R>,
  ): Promise<R>;
  cleanupPipelines(target: WorktreeRecordTarget): Promise<{
    readonly warnings: readonly string[];
    readonly failedRelocationIds: readonly string[];
  }>;
  turnDiffRepos(plan: T['discardPlan']): T['turnDiffRepo'][];
  cleanupTurnDiffRefs(
    target: WorktreeRecordTarget,
    repo: T['turnDiffRepo'],
  ): Promise<void>;
  discardFinalizeContext(
    target: WorktreeRecordTarget,
    plan: T['discardPlan'],
  ): T['finalizeContext'];
}
