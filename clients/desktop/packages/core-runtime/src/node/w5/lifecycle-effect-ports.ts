import type { WorktreeRecordTarget } from './lifecycle-ports';

export interface W5LiveResourcePort {
  holdFences<T>(work: () => Promise<T>): Promise<T>;
  fenceWorktree(target: WorktreeRecordTarget): Promise<void>;
  releaseWorktreeFence(target: WorktreeRecordTarget): Promise<void>;
  commitWorktreeFence(target: WorktreeRecordTarget): Promise<void>;
  drainWorktree(
    target: WorktreeRecordTarget,
    options?: { onSessionsDestroyed?: () => void },
  ): Promise<void>;
  purgeObservability(target: WorktreeRecordTarget): Promise<void>;
}

export interface W5LiveStateLease {
  readonly holderId: string;
  fenceWorktree(target: WorktreeRecordTarget): Promise<void>;
  releaseWorktreeFence(target: WorktreeRecordTarget): Promise<void>;
  commitWorktreeFence(target: WorktreeRecordTarget): Promise<void>;
  drainWorktree(target: WorktreeRecordTarget): Promise<void>;
}

export interface W5LiveStateLeasePort {
  holdFences<T>(work: (lease: W5LiveStateLease) => Promise<T>): Promise<T>;
}

export interface W5StopLiveWorkRequest extends WorktreeRecordTarget {
  cancelSetup: boolean;
  stopScriptsAndHooks: boolean;
}

export interface W5TeardownRequest extends WorktreeRecordTarget {
  multiRepo: boolean;
  operation: string;
  tolerateFailure: boolean;
  executionId: string;
}

export type W5TeardownFailureCode = 'TEARDOWN_TIMEOUT' | 'TEARDOWN_FAILED';

export class W5TeardownFailedError extends Error {
  constructor(
    message: string,
    readonly code: W5TeardownFailureCode = 'TEARDOWN_FAILED',
  ) {
    super(message);
    this.name = 'AutoArchiveTeardownFailedError';
  }
}

export interface W5TeardownPort {
  stopLiveWork(request: W5StopLiveWorkRequest): Promise<void>;
  runTeardown(request: W5TeardownRequest): Promise<{ warnings: string[] }>;
}

export interface W5ArchiveContainerTarget extends WorktreeRecordTarget {
  containerId: string;
  expectedCreatedAt: string;
}

export interface W5ArchiveCaptureTypes {
  readonly beginOptions: unknown;
  readonly capture: unknown;
  readonly gitCaptureInput: unknown;
  readonly gitCapture: unknown;
  readonly manifest: unknown;
  readonly teardownInput: unknown;
  readonly teardownPlan: unknown;
  readonly checkoutRemoval: unknown;
  readonly quarantineRemoval: unknown;
  readonly branchDeletion: unknown;
  readonly payloadCopy: unknown;
}

export interface W5ArchiveCapturePort<T extends W5ArchiveCaptureTypes> {
  begin(
    target: W5ArchiveContainerTarget,
    options: T['beginOptions'],
  ): Promise<T['capture']>;
  captureGit(
    target: W5ArchiveContainerTarget,
    input: T['gitCaptureInput'],
  ): Promise<T['gitCapture']>;
  discardIncompleteCapture(
    target: W5ArchiveContainerTarget,
    options?: { allowMissingWorktree?: boolean },
  ): Promise<boolean>;
  commit(manifest: T['manifest']): Promise<void>;
  completeGitCapture(target: W5ArchiveContainerTarget): Promise<void>;
  prepareTeardown(
    target: W5ArchiveContainerTarget,
    input: T['teardownInput'],
  ): Promise<T['teardownPlan']>;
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

export interface W5ArchiveEvidenceTypes {
  readonly manifest: unknown;
  readonly removalAdmissionRequest: unknown;
  readonly removalAdmissionResponse: unknown;
}

export interface W5ArchivedWorktreeTarget extends WorktreeRecordTarget {
  expectedCreatedAt?: string;
}

export interface W5ArchiveEvidencePort<T extends W5ArchiveEvidenceTypes> {
  wasArchived(target: W5ArchivedWorktreeTarget): Promise<boolean>;
  checkWorktreeRemovalAdmission(
    request: T['removalAdmissionRequest'],
  ): Promise<T['removalAdmissionResponse']>;
  hasWorkspaceWorktreeWithUnavailableSource(
    workspaceId: string,
    kind: 'single-repo' | 'multi-repo',
  ): Promise<boolean>;
  assertNoLegacyArchiveRecovery(
    target: WorktreeRecordTarget,
    options?: { admitMissingCheckoutCapture?: boolean; readOnly?: boolean },
  ): Promise<void>;
  readManifest(
    workspaceId: string,
    containerId: string,
  ): Promise<T['manifest']>;
  listManifests(workspaceId: string): Promise<T['manifest'][]>;
}
