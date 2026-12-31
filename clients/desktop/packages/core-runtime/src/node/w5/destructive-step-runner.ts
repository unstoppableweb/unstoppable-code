import type {
  ArchiveTrigger,
  DestructiveRecoveryRecord,
} from '@canopy/protocol/remote-control/shell/lifecycle-journal';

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

export type W5DestructivePhase =
  | W5DestructiveStepPhase
  | `sidecar:${string}`
  | `discard:${string}`;

export interface W5DestructiveStepOptions {
  bestEffort?: boolean;
  stepFreeAsFirstChildStep?: boolean;
  error?: string;
  executionId?: string;
}

export interface W5DestructiveLifecycleAdmission<R> {
  operation: DestructiveRecoveryRecord['operation'];
  trigger?: ArchiveTrigger;
  workspaceId: string;
  worktreeId?: string;
  createdAt?: string;
  capturedKeys?: { storageKey: string; checkoutName: string };
  allowMissingRow?: boolean;
  resumeArchiveCleanup?: boolean;
  archiveManifestVersion?: 2 | 3;
  readCreatedAt?: () => Promise<string | null>;
  beforeEffects?: () => void;
  projectOutcome?: (result: R) => unknown;
  replay?: (outcome: unknown) => R;
}

export interface W5DestructiveSteps {
  step<T>(
    phase: W5DestructivePhase,
    work: () => Promise<T>,
    options?: W5DestructiveStepOptions,
  ): Promise<T>;
  canonicalRemoval<T>(
    phase: W5DestructivePhase,
    work: () => Promise<T>,
  ): Promise<T>;
  cleanup<T>(phase: W5DestructivePhase, work: () => Promise<T>): Promise<T>;
  resumable<T>(phase: W5DestructivePhase, work: () => Promise<T>): Promise<T>;
  stepFreeChildren<T>(work: () => Promise<T>): Promise<T>;
  markCleanupRequired(): void;
  operationId(): string | undefined;
  acknowledgeCaptureRefusal(): void;
}

export interface W5DiscardLifecycleAdmission<R> {
  workspaceId: string;
  worktreeId: string;
  createdAt: string;
  supersede?: DestructiveRecoveryRecord;
  resume?: DestructiveRecoveryRecord;
  ownedPaths: DestructiveRecoveryRecord['ownedPaths'];
  capturedKeys?: { storageKey: string; checkoutName: string };
  readCreatedAt: () => Promise<string | null>;
  projectOutcome: (result: R) => unknown;
}

export interface W5DestructiveStepRunner {
  run<R>(
    admission: W5DestructiveLifecycleAdmission<R>,
    work: (steps: W5DestructiveSteps) => Promise<R>,
  ): Promise<R>;
  runDiscard<R>(
    admission: W5DiscardLifecycleAdmission<R>,
    work: (steps: W5DestructiveSteps) => Promise<R>,
  ): Promise<R>;
  isStepFreeFailure(error: unknown): boolean;
}

export interface W5DestructiveAdmissionPort {
  assertNoRecovery(
    workspaceId: string,
    worktreeId?: string,
    includeCleanup?: boolean,
  ): Promise<void>;
  findCompletedArchive(
    workspaceId: string,
    worktreeId: string,
    createdAt?: string,
  ): Promise<DestructiveRecoveryRecord | null>;
}
