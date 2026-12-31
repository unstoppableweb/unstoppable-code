import {
  CLOUD_SANDBOX_TIMEOUT_MS,
  CORE_CONTRACT_VIOLATION,
  CoreApiError,
  type CoreFacade,
} from '@/lib/agentic-core/core-facade';
import type {
  CoreGitOperation,
  CoreGitStatus,
  CoreProjectCheckoutOverride,
} from '@/lib/agentic-core/types';
import type { GitHubBranchHead } from '@/lib/github/app-client';
import { GitHubApiError } from '@/lib/github/app-client';
import type { GitHubCloudConnectionService } from '@/lib/github/cloud-connection';
import { GitHubCloudConnectionError } from '@/lib/github/cloud-connection-errors';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import {
  setupFromSandbox,
  aggregateRepositorySetup,
} from './cloud-worktree-setup-status';
import type { Prisma } from '../../../generated/client';
import { CloudNotFoundError } from './cloud-errors';
import { assertCloudWorktreeMintable } from './cloud-execution-guard';
import { assertWorktreeComputeFundable } from './cloud-worktree-funding';
import {
  createCloudProvisioningClaim,
  readSandboxClaimRevision,
  readWorktreeGitSessionClaimKey,
} from './cloud-provisioning-claim';
import type { CloudRepositoryGitHubPort } from './cloud-repository-run';
import {
  convergeWorktreeSandboxDesiredHostPorts,
  effectiveHostPorts,
  getOwnedWorkspace,
  hostPortsEqual,
  MAX_FRESH_SANDBOXES_PER_WINDOW,
} from './cloud-service';
import { lockCloudWorkspace } from './cloud-workspace-lock';
import {
  isCoreGitBranchName,
  isGitBranchName,
  readCloudWorktreeErrorDetails,
  readOriginUpstreamBranch,
  type CloudWorktreeArchiveBlockDto,
  type CloudWorktreeErrorCode,
  type CloudWorktreeErrorDetails,
} from './cloud-worktree-contracts';
import {
  CLOUD_WORKTREE_ERROR_COPY,
  CloudWorktreeError,
  cloudWorktreeChanged,
} from './cloud-worktree-errors';
import { readCloudWorktreeRecoverySpec } from './cloud-worktree-recovery-spec';
import {
  startWorktreeRecoverySession,
  WorktreeGitSessionError,
} from './cloud-worktree-git-session';
import {
  CLOUD_WORKTREE_RECOVERY_SOURCES,
  parseCloudWorktreeRecoveryProgress,
  worktreeRecoverySessionIdempotencyKey,
  WORKTREE_JOB_LEASE_MS,
  WorktreeJobGuardError,
  type CloudWorktreeRecoveryBase,
  type CloudWorktreeRecoveryIntentKind,
  type CloudWorktreeRecoveryObservation,
  type CloudWorktreeRecoveryProgressV1,
  type CloudWorktreeRecoveryRestoreProgress,
  type CloudWorktreeRecoverySourceKind,
  type CloudWorktreeRecoveryRepositorySource,
  type CloudWorktreeRecoveryStoredSource,
  type WorktreeJobGuard,
} from './cloud-worktree-jobs';
import {
  parseCloudWorktreeCheckpointReceipt,
  toCoreCheckoutOverrides,
  worktreeSandboxName,
  type CloudWorktreeCheckpointReceiptV1,
  type CloudWorktreeProvisioningSpecV1,
} from './cloud-worktree-spec';
import {
  WORKTREE_REPOSITORY_ORDER,
  acquireWorktreeJobLease,
  assertWorktreeRecoveryGuardHeld,
  beginWorktreeRecoveryLocked,
  completeWorktreeRecoveryCutoverLocked,
  finishWorktreeRecoveryCancelLocked,
  lockCloudWorktree,
  readOwnedWorktreeRow,
  readWorktreeSessionStartFacts,
  releaseWorktreeJobLease,
  renewWorktreeJobLease,
  requestWorktreeRecoveryCancel,
  restartWorktreeRecoveryAttemptLocked,
  retainWorktreeSandboxForCleanup,
  retireWorktreeGitSession,
  writeWorktreeRecoveryProgress,
  type WorktreeRecoveryWriteChanges,
} from './cloud-worktree-store';
import {
  recordLateWorktreeResourceForPurge,
  WORKTREE_PURGE_QUIET_WINDOW_MS,
} from './cloud-worktree-purge-store';
import type { SandboxDetail } from './cloud-worktree-verification';
import { mountAtPath, repositoryMountPath } from './core-wire';
import {
  claimWorktreeRecoveryAdmission,
  releaseRejectedWorktreeRecoveryAdmission,
} from './sandbox-admission';

const log = loggerFor('cloud-worktree-recovery');

export const CLOUD_WORKTREE_RECOVERY_BUDGET_MS = 20_000;
const POLL_INTERVAL_MS = 1_000;
const REPLAY_BACKOFF_MS = 5_000;
const BUSY_BACKOFF_MS = 5_000;
const MAX_GIT_WAIT_MS = 25_000;
const MAX_PASSES = 200;
const DEFINITIVE_REFUSALS: readonly number[] = [400, 401, 403, 404, 422];
export const COMMIT_SHA = /^[0-9a-f]{40}$/;

export const NOT_READY_GIT_CODES: ReadonlySet<string> = new Set([
  'GIT_REPOSITORY_NOT_READY',
  'SANDBOX_NOT_READY',
]);
export const MISSING_CHECKOUT_CODES: ReadonlySet<string> = new Set([
  'GIT_CHECKOUT_MISSING',
  'SANDBOX_CHECKOUT_MISSING',
]);
const BUSY_CODES: ReadonlySet<string> = new Set([
  'SANDBOX_LEASE_CONFLICT',
  'SANDBOX_COMMAND_TERMINATION_PENDING',
  'SANDBOX_GITHUB_AUTH_CONFLICT',
]);
const NEVER_RAN_CODES: ReadonlySet<string> = new Set([
  ...BUSY_CODES,
  'SANDBOX_NOT_READY_FOR_GIT_OPERATION',
  'SANDBOX_COMMAND_DISPATCH_FAILED',
]);
export const ASLEEP_CODES: ReadonlySet<string> = new Set([
  'SANDBOX_NOT_READY',
  'SANDBOX_STOPPING',
]);
const NETWORK_GATE_CODE = 'SANDBOX_GIT_NETWORK_OPERATIONS_DISABLED';

const RESTORE_REFUSAL_REASONS: Readonly<Record<string, string>> = {
  GIT_WORKTREE_NOT_CLEAN: 'worktree-not-clean',
  GIT_RESTORE_PATH_COLLISION: 'path-collision',
  GIT_RESTORE_BRANCH_CONFLICT: 'branch-conflict',
  GIT_RESTORE_WOULD_ORPHAN_COMMITS: 'would-orphan-commits',
  GIT_CHECKPOINT_MISMATCH: 'checkpoint-mismatch',
  GIT_CHECKPOINT_NOT_FOUND: 'checkpoint-not-found',
  GIT_CHECKPOINT_SOURCE_NOT_FOUND: 'checkpoint-source-not-found',
  GIT_CHECKPOINT_INVALID: 'checkpoint-invalid',
  GIT_INDEX_UNMERGED: 'index-unmerged',
  GIT_CHECKPOINT_UNSUPPORTED_STATE: 'unsupported-state',
  GIT_HEAD_MISMATCH: 'head-mismatch',
  GIT_BRANCH_MISMATCH: 'branch-mismatch',
  GIT_REPOSITORY_NOT_READY: 'repository-not-ready',
  GIT_FETCH_FAILED: 'fetch-failed',
  GIT_CREDENTIALS_UNAVAILABLE: 'credentials-unavailable',
};
const CHECKPOINT_MISSING_CODES: ReadonlySet<string> = new Set([
  'GIT_CHECKPOINT_NOT_FOUND',
  'GIT_CHECKPOINT_SOURCE_NOT_FOUND',
]);

export type CloudWorktreeRecoveryCorePort = Pick<
  CoreFacade,
  | 'createSandbox'
  | 'getSandbox'
  | 'listSandboxes'
  | 'stopSandbox'
  | 'deleteSandbox'
  | 'deleteAgentSession'
  | 'findAgentSessionByClientIdempotencyKey'
  | 'updateSandboxPorts'
  | 'getSessionGitStatus'
  | 'postSessionGitRestoreCheckpoint'
  | 'getSessionGitOperation'
>;

export interface CloudWorktreeRecoveryDependencies {
  readonly core: CloudWorktreeRecoveryCorePort;
  readonly github: Pick<CloudRepositoryGitHubPort, 'getBranchHead'>;
  readonly connection: Pick<
    GitHubCloudConnectionService,
    'requireGitHubCloudAccess' | 'markGitHubCloudNeedsReauth'
  >;
  readonly now: () => Date;
  readonly sleep?: (ms: number) => Promise<void>;
}

export type CloudWorktreeRecoverySource = CloudWorktreeRecoverySourceKind;

export type CloudWorktreeRecoveryChoice = 'retry' | 'cancel';

export type CloudWorktreeRecoveryOutcome =
  | { readonly kind: 'recovered' }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'blocked' }
  | { readonly kind: 'pending' }
  | { readonly kind: 'superseded' };

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function sleepFor(
  deps: CloudWorktreeRecoveryDependencies,
  ms: number,
): Promise<void> {
  if (deps.sleep !== undefined) {
    await deps.sleep(ms);
    return;
  }
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function transientCoreError(error: unknown): boolean {
  return (
    !(error instanceof CoreApiError) ||
    error.code === CORE_CONTRACT_VIOLATION ||
    error.status === 0 ||
    error.status === 408 ||
    error.status === 429 ||
    error.status >= 500
  );
}

function busyRetryAfterMs(error: unknown): number {
  if (error instanceof CoreApiError) {
    const metadata = error.metadata;
    if (typeof metadata === 'object' && metadata !== null) {
      const retryAfterMs: unknown = Reflect.get(metadata, 'retryAfterMs');
      if (
        typeof retryAfterMs === 'number' &&
        Number.isFinite(retryAfterMs) &&
        retryAfterMs > 0
      ) {
        return Math.min(retryAfterMs, 60_000);
      }
    }
  }
  return BUSY_BACKOFF_MS;
}

export async function readWorktreeContext(worktreeId: number): Promise<{
  readonly externalId: string;
  readonly workspaceId: number;
  readonly workspaceExternalId: string;
  readonly accountId: number;
  readonly ownerUserId: number;
  readonly coreAccountId: string;
} | null> {
  const row = await prisma.cloudWorktree.findUnique({
    where: { id: worktreeId },
    select: {
      externalId: true,
      cloudWorkspaceId: true,
      cloudWorkspace: {
        select: {
          externalId: true,
          accountId: true,
          account: { select: { userId: true } },
        },
      },
    },
  });
  if (row === null) return null;
  const account = await prisma.cloudAccount.findUnique({
    where: { id: row.cloudWorkspace.accountId },
    select: { coreContextAccountId: true },
  });
  if (account === null || account.coreContextAccountId === '') {
    throw new Error('Cloud worktree account has no Core tenancy.');
  }
  return {
    externalId: row.externalId,
    workspaceId: row.cloudWorkspaceId,
    workspaceExternalId: row.cloudWorkspace.externalId,
    accountId: row.cloudWorkspace.accountId,
    ownerUserId: row.cloudWorkspace.account.userId,
    coreAccountId: account.coreContextAccountId,
  };
}

export async function releaseLease(
  worktreeId: number,
  token: string,
): Promise<void> {
  try {
    await releaseWorktreeJobLease(worktreeId, token);
  } catch (error) {
    log.warn('cloud worktree recovery lease release deferred', {
      worktreeId,
      error: errorMessage(error),
    });
  }
}

export function singleUserOwnedMount(
  detail: Awaited<ReturnType<CloudWorktreeRecoveryCorePort['getSandbox']>>,
): string | null {
  const owned = detail.projectMounts.filter(
    (mount) => mount.refreshPolicy === 'USER_OWNED',
  );
  const [only] = owned;
  return owned.length === 1 && only !== undefined ? only.externalId : null;
}

interface RecoveryJob {
  readonly deps: CloudWorktreeRecoveryDependencies;
  readonly worktreeId: number;
  readonly worktreeExternalId: string;
  readonly workspaceId: number;
  readonly workspaceExternalId: string;
  readonly accountId: number;
  readonly ownerUserId: number;
  readonly coreAccountId: string;
  readonly spec: CloudWorktreeProvisioningSpecV1;
  readonly mountPaths: Readonly<Record<string, string>> | null;
  readonly deadlineMs: number;
  guard: WorktreeJobGuard;
  renewedAt: number;
}

interface RecoveryRepository {
  readonly id: number;
  readonly externalId: string;
}

interface RecoveryPass {
  progress: CloudWorktreeRecoveryProgressV1;
  readonly repositories: readonly RecoveryRepository[];
  readonly claims: readonly string[];
}

type RepositorySources = Readonly<
  Record<string, CloudWorktreeRecoveryRepositorySource>
>;

function sourceRepositories(
  job: RecoveryJob,
  pass: RecoveryPass,
): RepositorySources | null {
  const { source } = pass.progress;
  let entries: RepositorySources;
  if ('version' in source) {
    entries = source.repositories;
  } else {
    const [mount] = job.spec.mounts;
    const [repository] = pass.repositories;
    if (
      mount === undefined ||
      repository === undefined ||
      pass.repositories.length !== 1
    ) {
      return null;
    }
    const receipt =
      source.kind === 'checkpoint'
        ? source.receipts[repository.externalId]
        : null;
    if (receipt === undefined) return null;
    entries = {
      [repository.externalId]: {
        templateProjectId: mount.templateProjectId,
        mountPath: null,
        base: source.base,
        receipt,
      },
    };
  }
  const templateProjectIds = Object.values(entries).map(
    (entry) => entry.templateProjectId,
  );
  return Object.keys(entries).length === pass.repositories.length &&
    pass.repositories.every(
      (repository) => entries[repository.externalId] !== undefined,
    ) &&
    templateProjectIds.length === job.spec.mounts.length &&
    job.spec.mounts.every((mount) =>
      templateProjectIds.includes(mount.templateProjectId),
    )
    ? entries
    : null;
}

function sourcesOf(job: RecoveryJob, pass: RecoveryPass): RepositorySources {
  const sources = sourceRepositories(job, pass);
  if (sources === null) {
    throw new Error('Cloud worktree recovery source does not match.');
  }
  return sources;
}

function sourceOf(
  job: RecoveryJob,
  pass: RecoveryPass,
  repository: RecoveryRepository,
): CloudWorktreeRecoveryRepositorySource {
  const entry = sourcesOf(job, pass)[repository.externalId];
  if (entry === undefined) {
    throw new Error('Cloud worktree recovery source does not match.');
  }
  return entry;
}

type StepResult =
  | { readonly next: 'continue' }
  | { readonly next: 'wait' }
  | { readonly next: 'pending' }
  | { readonly next: 'blocked' }
  | { readonly next: 'recovered' }
  | { readonly next: 'cancelled' }
  | { readonly next: 'superseded' };

const CONTINUE: StepResult = { next: 'continue' };
const WAIT: StepResult = { next: 'wait' };
const SUPERSEDED: StepResult = { next: 'superseded' };

function candidateOf(pass: RecoveryPass): string {
  const sandboxId = pass.progress.candidate.sandboxId;
  if (sandboxId === undefined) throw new WorktreeJobGuardError();
  return sandboxId;
}

function maintenanceOf(pass: RecoveryPass): string {
  const sessionId = pass.progress.candidate.maintenanceSessionId;
  if (sessionId === undefined) throw new WorktreeJobGuardError();
  return sessionId;
}

async function keepLease(job: RecoveryJob): Promise<boolean> {
  const now = job.deps.now();
  if (now.getTime() - job.renewedAt < WORKTREE_JOB_LEASE_MS / 2) return true;
  const renewed = await renewWorktreeJobLease(
    job.worktreeId,
    job.guard.leaseToken,
    now,
    WORKTREE_JOB_LEASE_MS,
  );
  if (renewed) job.renewedAt = now.getTime();
  return renewed;
}

async function persist(
  job: RecoveryJob,
  pass: RecoveryPass,
  progress: CloudWorktreeRecoveryProgressV1,
  changes?: WorktreeRecoveryWriteChanges,
): Promise<void> {
  if (!(await writeWorktreeRecoveryProgress(job.guard, progress, changes))) {
    throw new WorktreeJobGuardError();
  }
  pass.progress = progress;
}

async function recordIntent(
  job: RecoveryJob,
  pass: RecoveryPass,
  kind: CloudWorktreeRecoveryIntentKind,
  idempotencyKey: string,
  changes?: WorktreeRecoveryWriteChanges,
): Promise<void> {
  const current = pass.progress.pendingIntent;
  if (
    current?.kind === kind &&
    current.idempotencyKey === idempotencyKey &&
    changes === undefined
  ) {
    return;
  }
  await persist(
    job,
    pass,
    { ...pass.progress, pendingIntent: { kind, idempotencyKey } },
    changes,
  );
}

async function waitUntilLater(
  job: RecoveryJob,
  pass: RecoveryPass,
  ms: number,
): Promise<StepResult> {
  await persist(job, pass, {
    ...pass.progress,
    nextAttemptAt: new Date(job.deps.now().getTime() + ms).toISOString(),
  });
  return { next: 'pending' };
}

type RecoveryBlockChoices = readonly ('retry' | 'cancel')[];

const RETRY_OR_CANCEL: RecoveryBlockChoices = ['retry', 'cancel'];
const CANCEL_ONLY: RecoveryBlockChoices = ['cancel'];

function recoveryBlock(
  code: CloudWorktreeErrorCode,
  reason: string,
  options: {
    readonly repositoryId?: string | null;
    readonly details?: CloudWorktreeErrorDetails;
    readonly choices?: RecoveryBlockChoices;
  } = {},
): CloudWorktreeArchiveBlockDto {
  const choices = options.choices ?? RETRY_OR_CANCEL;
  return {
    code,
    repositoryId: options.repositoryId ?? null,
    message: CLOUD_WORKTREE_ERROR_COPY[code],
    retryable: choices.includes('retry'),
    details: readCloudWorktreeErrorDetails({ ...options.details, reason }),
    choices: [...choices],
  };
}

function failedBlock(
  reason: string,
  repositoryId?: string | null,
  details?: CloudWorktreeErrorDetails,
): CloudWorktreeArchiveBlockDto {
  return recoveryBlock('cloud-worktree-recovery-failed', reason, {
    ...(repositoryId === undefined ? {} : { repositoryId }),
    ...(details === undefined ? {} : { details }),
  });
}

async function blockRecovery(
  job: RecoveryJob,
  pass: RecoveryPass,
  block: CloudWorktreeArchiveBlockDto,
  progress: CloudWorktreeRecoveryProgressV1 = pass.progress,
  changes?: WorktreeRecoveryWriteChanges,
): Promise<StepResult> {
  await persist(
    job,
    pass,
    {
      ...progress,
      pendingIntent: undefined,
      nextAttemptAt: undefined,
      block,
    },
    changes,
  );
  log.warn('cloud worktree recovery blocked', {
    worktreeId: job.worktreeId,
    attempt: pass.progress.attempt,
    revision: job.guard.sandboxRevision,
    code: block.code,
    reason: block.details?.reason ?? null,
  });
  return { next: 'blocked' };
}

async function stopRetiredSandbox(
  job: {
    readonly deps: CloudWorktreeRecoveryDependencies;
    readonly worktreeId: number;
  },
  coreAccountId: string,
  sandboxId: string,
): Promise<void> {
  try {
    await job.deps.core.stopSandbox(coreAccountId, sandboxId);
  } catch (error) {
    log.warn('retired cloud worktree recovery candidate not stopped', {
      worktreeId: job.worktreeId,
      sandboxId,
      error: errorMessage(error),
    });
  }
}

async function retireCandidateAndBlock(
  job: RecoveryJob,
  pass: RecoveryPass,
  reason: string,
  repositoryId: string | null,
): Promise<StepResult> {
  const { candidate } = pass.progress;
  const sandboxId = candidate.sandboxId;
  const result = await blockRecovery(
    job,
    pass,
    failedBlock(reason, repositoryId),
    {
      ...pass.progress,
      candidate: { revision: candidate.revision },
      sample: undefined,
      restores: undefined,
      verified: undefined,
      portsApplied: undefined,
      appliedHostPorts: undefined,
    },
    {
      retireSandboxIds: sandboxId === undefined ? [] : [sandboxId],
      retireSessionIds:
        candidate.maintenanceSessionId === undefined
          ? []
          : [candidate.maintenanceSessionId],
    },
  );
  if (sandboxId !== undefined) {
    await stopRetiredSandbox(job, job.coreAccountId, sandboxId);
  }
  return result;
}

async function readPass(job: RecoveryJob): Promise<RecoveryPass | null> {
  const row = await prisma.cloudWorktree.findUnique({
    where: { id: job.worktreeId },
    include: {
      repositories: { orderBy: WORKTREE_REPOSITORY_ORDER },
    },
  });
  const { guard } = job;
  if (
    row === null ||
    row.purgedAt !== null ||
    row.jobLeaseToken !== guard.leaseToken ||
    row.lifecycleRevision !== guard.lifecycleRevision ||
    row.sandboxRevision !== guard.sandboxRevision ||
    row.coreSandboxId !== guard.coreSandboxId ||
    row.archiveAttempt !== guard.attempt ||
    row.recoveryProgress === null
  ) {
    return null;
  }
  const progress = parseCloudWorktreeRecoveryProgress(row.recoveryProgress);
  if (progress === null) {
    throw new Error('Cloud worktree recovery progress is unreadable.');
  }
  if (progress.candidate.revision !== guard.sandboxRevision) return null;
  return {
    progress,
    repositories: row.repositories.map((repository) => ({
      id: repository.id,
      externalId: repository.externalId,
    })),
    claims: row.coreProvisioningClaims,
  };
}

async function runRecovery(
  job: RecoveryJob,
  options: { readonly respectBackoff: boolean },
): Promise<CloudWorktreeRecoveryOutcome> {
  const outcome = await runPasses(job, options);
  if (outcome.kind === 'superseded') await abandonIfOrphaned(job);
  return outcome;
}

async function runPasses(
  job: RecoveryJob,
  options: { readonly respectBackoff: boolean },
): Promise<CloudWorktreeRecoveryOutcome> {
  try {
    for (let passes = 0; passes < MAX_PASSES; passes += 1) {
      if (!(await keepLease(job))) return { kind: 'superseded' };
      const pass = await readPass(job);
      if (pass === null) return { kind: 'superseded' };
      const { nextAttemptAt } = pass.progress;
      if (
        passes === 0 &&
        options.respectBackoff &&
        nextAttemptAt !== undefined &&
        Date.parse(nextAttemptAt) > job.deps.now().getTime()
      ) {
        return { kind: 'pending' };
      }
      const result = await advanceStep(job, pass);
      switch (result.next) {
        case 'continue':
          continue;
        case 'wait':
          if (job.deps.now().getTime() + POLL_INTERVAL_MS > job.deadlineMs) {
            return { kind: 'pending' };
          }
          await sleepFor(job.deps, POLL_INTERVAL_MS);
          continue;
        case 'pending':
          return { kind: 'pending' };
        case 'blocked':
          return { kind: 'blocked' };
        case 'recovered':
          return { kind: 'recovered' };
        case 'cancelled':
          return { kind: 'cancelled' };
        case 'superseded':
          return { kind: 'superseded' };
      }
    }
    return { kind: 'pending' };
  } catch (error) {
    if (error instanceof WorktreeJobGuardError) return { kind: 'superseded' };
    throw error;
  }
}

async function abandonIfOrphaned(job: RecoveryJob): Promise<void> {
  const row = await prisma.cloudWorktree.findUnique({
    where: { id: job.worktreeId },
    select: {
      purgedAt: true,
      recoveryProgress: true,
      coreProvisioningClaims: true,
      cloudWorkspace: { select: { purgedAt: true } },
    },
  });
  if (
    row === null ||
    (row.purgedAt === null && row.cloudWorkspace.purgedAt === null)
  ) {
    return;
  }
  const progress = parseCloudWorktreeRecoveryProgress(row.recoveryProgress);
  if (progress === null) return;
  const { sandboxId, maintenanceSessionId, revision } = progress.candidate;
  if (maintenanceSessionId !== undefined) {
    const key = worktreeRecoverySessionIdempotencyKey(
      job.worktreeExternalId,
      revision,
    );
    const token =
      row.coreProvisioningClaims.find(
        (claim) => readWorktreeGitSessionClaimKey(claim) === key,
      ) ?? '';
    if (
      !(await retireWorktreeGitSession(
        job.worktreeId,
        maintenanceSessionId,
        token,
      ))
    ) {
      await deleteUnownedSession(job, maintenanceSessionId);
    }
  }
  if (sandboxId === undefined) return;
  if (await retainWorktreeSandboxForCleanup(job.worktreeId, sandboxId)) {
    await stopRetiredSandbox(job, job.coreAccountId, sandboxId);
    return;
  }
  try {
    await job.deps.core.deleteSandbox(job.coreAccountId, sandboxId);
  } catch (error) {
    const recorded = await recordLateWorktreeResourceForPurge(job.worktreeId, {
      sandboxId,
    }).catch((): boolean => false);
    log.error('orphaned cloud worktree recovery candidate not deleted', {
      worktreeId: job.worktreeId,
      sandboxId,
      recordedForPurge: recorded,
      error: errorMessage(error),
    });
  }
}

async function deleteUnownedSession(
  job: RecoveryJob,
  sessionId: string,
): Promise<void> {
  try {
    await job.deps.core.deleteAgentSession(job.coreAccountId, sessionId);
  } catch (error) {
    const recorded = await recordLateWorktreeResourceForPurge(job.worktreeId, {
      sessionId,
    }).catch((): boolean => false);
    log.error('orphaned cloud worktree recovery session not deleted', {
      worktreeId: job.worktreeId,
      sessionId,
      recordedForPurge: recorded,
      error: errorMessage(error),
    });
  }
}

async function advanceStep(
  job: RecoveryJob,
  pass: RecoveryPass,
): Promise<StepResult> {
  const { progress } = pass;
  if (progress.cancelRequested === true) return cancelStep(job, pass);
  if (progress.block !== undefined) return { next: 'blocked' };
  if (sourceRepositories(job, pass) === null) {
    return blockRecovery(
      job,
      pass,
      recoveryBlock('cloud-worktree-recovery-failed', 'source-mismatch', {
        choices: CANCEL_ONLY,
      }),
    );
  }
  const { candidate } = progress;
  if (candidate.sandboxId === undefined) return mintCandidate(job, pass);
  if (candidate.mounts === undefined) return awaitCandidate(job, pass);
  if (candidate.maintenanceSessionId === undefined) {
    return maintenanceSession(job, pass);
  }
  if (progress.sample === undefined) return sampleCandidate(job, pass);
  if (progress.source.kind === 'checkpoint') {
    for (const repository of pass.repositories) {
      if (progress.restores?.[repository.externalId]?.outcome !== 'RESTORED') {
        return restoreRepository(job, pass, repository);
      }
    }
  }
  if (progress.verified === undefined) return verifyCandidate(job, pass);
  if (progress.portsApplied !== true) return applyHostPorts(job, pass);
  return cutover(job, pass);
}

function candidateName(job: RecoveryJob): string {
  return worktreeSandboxName(job.worktreeExternalId, job.guard.sandboxRevision);
}

function ownSandboxNamePrefix(job: RecoveryJob): string {
  return `worktree:${job.worktreeExternalId}:`;
}

type CandidateDispatch =
  | { readonly kind: 'not-dispatched'; readonly error: unknown }
  | {
      readonly kind: 'created';
      readonly sandbox: { readonly externalId: string; readonly name: string };
    }
  | { readonly kind: 'rejected'; readonly code: string | null }
  | { readonly kind: 'conflict'; readonly code: string | null }
  | { readonly kind: 'ambiguous'; readonly error: unknown };

async function dispatchCandidateSandbox(
  job: RecoveryJob,
  sources: RepositorySources,
): Promise<CandidateDispatch> {
  const { spec } = job;
  let projectCheckoutOverrides: readonly CoreProjectCheckoutOverride[];
  try {
    const { mountPaths } = job;
    projectCheckoutOverrides = toCoreCheckoutOverrides(spec, {
      kind: 'recovery',
      worktreeExternalId: job.worktreeExternalId,
      sandboxRevision: job.guard.sandboxRevision,
      bases: Object.fromEntries(
        Object.values(sources).map((entry) => [
          entry.templateProjectId,
          entry.base,
        ]),
      ),
    }).map((override) => {
      const path = mountPaths?.[override.templateProjectId];
      return path === undefined
        ? override
        : { ...override, subdirectoryName: path };
    });
    const workspace = await getOwnedWorkspace(
      job.ownerUserId,
      job.workspaceExternalId,
    );
    assertCloudWorktreeMintable(workspace);
    if (workspace.repositorySandboxTemplateId !== spec.templateId) {
      throw new CloudWorktreeError('cloud-worktree-template-not-ready');
    }
    await assertWorktreeRecoveryGuardHeld(job.guard);
  } catch (error) {
    return { kind: 'not-dispatched', error };
  }
  try {
    const sandbox = await job.deps.core.createSandbox(job.coreAccountId, {
      name: candidateName(job),
      sandboxTemplateId: spec.templateId,
      launchMode: 'IMMEDIATE',
      workspaceRuntime: spec.workspaceRuntime,
      projectCheckoutOverrides,
      envPlaintext: spec.envPlaintext,
      ...(spec.ports === null ? {} : { ports: spec.ports }),
    });
    return { kind: 'created', sandbox };
  } catch (error) {
    if (!(error instanceof CoreApiError)) return { kind: 'ambiguous', error };
    if (DEFINITIVE_REFUSALS.includes(error.status)) {
      return { kind: 'rejected', code: error.code ?? null };
    }
    if (error.status === 409) {
      return { kind: 'conflict', code: error.code ?? null };
    }
    return { kind: 'ambiguous', error };
  }
}

async function retainSandboxesNamed(
  job: RecoveryJob,
  name: string,
): Promise<readonly string[] | null> {
  let sandboxes: Awaited<
    ReturnType<CloudWorktreeRecoveryCorePort['listSandboxes']>
  >;
  try {
    sandboxes = await job.deps.core.listSandboxes(job.coreAccountId);
  } catch (error) {
    log.warn('cloud worktree recovery could not list sandboxes', {
      worktreeId: job.worktreeId,
      error: errorMessage(error),
    });
    return null;
  }
  const retained: string[] = [];
  for (const sandbox of sandboxes) {
    if (sandbox.name === name && sandbox.status !== 'DELETED') {
      if (
        await retainWorktreeSandboxForCleanup(
          job.worktreeId,
          sandbox.externalId,
        )
      ) {
        retained.push(sandbox.externalId);
      }
    }
  }
  return retained;
}

async function releaseUnusedClaim(
  job: RecoveryJob,
  token: string,
  claimedAt: Date,
): Promise<void> {
  try {
    await releaseRejectedWorktreeRecoveryAdmission({
      guard: job.guard,
      provisioningToken: token,
      claimedAt,
    });
  } catch (error) {
    log.warn('cloud worktree recovery claim release deferred', {
      worktreeId: job.worktreeId,
      error: errorMessage(error),
    });
  }
}

async function mintCandidate(
  job: RecoveryJob,
  pass: RecoveryPass,
): Promise<StepResult> {
  const name = candidateName(job);
  const claimedAt = job.deps.now();
  const admission = await claimWorktreeRecoveryAdmission({
    accountId: job.accountId,
    guard: job.guard,
    claimedAt,
    limit: MAX_FRESH_SANDBOXES_PER_WINDOW,
    windowMs: CLOUD_SANDBOX_TIMEOUT_MS,
  });
  if (admission.kind === 'lost') return lifecycleRefusal(job);
  if (admission.kind === 'capacity') {
    return waitUntilLater(job, pass, admission.retryAfterSeconds * 1_000);
  }
  const token = admission.provisioningToken;
  const fresh = admission.kind === 'claimed';
  await recordIntent(job, pass, 'create', name);
  const outcome = await dispatchCandidateSandbox(job, sourcesOf(job, pass));
  switch (outcome.kind) {
    case 'not-dispatched':
      if (outcome.error instanceof WorktreeJobGuardError) {
        throw outcome.error;
      }
      if (fresh) await releaseUnusedClaim(job, token, claimedAt);
      if (
        outcome.error instanceof CloudWorktreeError &&
        outcome.error.code === 'cloud-worktree-template-not-ready'
      ) {
        return blockRecovery(
          job,
          pass,
          recoveryBlock(
            'cloud-worktree-template-not-ready',
            'template-not-ready',
          ),
        );
      }
      throw outcome.error;
    case 'created':
      return recordCandidate(job, pass, outcome.sandbox, name, token);
    case 'rejected':
      if (fresh) await releaseUnusedClaim(job, token, claimedAt);
      log.warn('cloud worktree recovery candidate refused', {
        worktreeId: job.worktreeId,
        code: outcome.code,
      });
      return blockRecovery(
        job,
        pass,
        failedBlock(
          pass.progress.source.kind === 'checkpoint'
            ? 'candidate-rejected'
            : 'base-unavailable',
        ),
      );
    case 'conflict': {
      const retained = await retainSandboxesNamed(job, name);
      if (retained === null) {
        return waitUntilLater(job, pass, REPLAY_BACKOFF_MS);
      }
      return blockRecovery(
        job,
        pass,
        failedBlock('candidate-conflict'),
        pass.progress,
        retained.length > 0 ? { settleClaims: [token] } : undefined,
      );
    }
    case 'ambiguous':
      log.warn('cloud worktree recovery candidate create unresolved', {
        worktreeId: job.worktreeId,
        sandboxName: name,
        error: errorMessage(outcome.error),
      });
      return waitUntilLater(job, pass, REPLAY_BACKOFF_MS);
  }
}

async function recordCandidate(
  job: RecoveryJob,
  pass: RecoveryPass,
  sandbox: { readonly externalId: string; readonly name: string },
  name: string,
  token: string,
): Promise<StepResult> {
  if (sandbox.name !== name) {
    const ours = sandbox.name.startsWith(ownSandboxNamePrefix(job));
    if (ours) {
      await retainWorktreeSandboxForCleanup(job.worktreeId, sandbox.externalId);
    } else {
      log.error('cloud worktree recovery create answered an unproven sandbox', {
        worktreeId: job.worktreeId,
        sandboxId: sandbox.externalId,
        sandboxName: sandbox.name,
        expectedName: name,
      });
    }
    return blockRecovery(job, pass, failedBlock('candidate-mismatch'));
  }
  const written = await writeWorktreeRecoveryProgress(
    job.guard,
    {
      ...pass.progress,
      pendingIntent: undefined,
      nextAttemptAt: undefined,
      candidate: { ...pass.progress.candidate, sandboxId: sandbox.externalId },
    },
    { settleClaims: [token] },
  );
  if (!written) {
    if (!(await stillGuardedByClaim(job, token))) {
      await retainWorktreeSandboxForCleanup(job.worktreeId, sandbox.externalId);
    }
    throw new WorktreeJobGuardError();
  }
  log.info('cloud worktree recovery candidate created', {
    worktreeId: job.worktreeId,
    revision: job.guard.sandboxRevision,
    sandboxId: sandbox.externalId,
  });
  return CONTINUE;
}

async function stillGuardedByClaim(
  job: RecoveryJob,
  token: string,
): Promise<boolean> {
  const row = await prisma.cloudWorktree.findUnique({
    where: { id: job.worktreeId },
    select: {
      purgedAt: true,
      recoveryProgress: true,
      coreProvisioningClaims: true,
    },
  });
  if (row === null || row.purgedAt !== null) return false;
  const progress = parseCloudWorktreeRecoveryProgress(row.recoveryProgress);
  return (
    progress !== null &&
    progress.cancelRequested !== true &&
    progress.candidate.revision === job.guard.sandboxRevision &&
    row.coreProvisioningClaims.includes(token)
  );
}

function mountFailureReason(code: string | null): string {
  if (code === 'SANDBOX_SETUP_COMMAND_FAILED') return 'candidate-setup-failed';
  if (code === 'SANDBOX_PROJECT_SETUP_FAILED') return 'candidate-setup-failed';
  if (code !== null && MISSING_CHECKOUT_CODES.has(code)) {
    return 'candidate-checkout-missing';
  }
  return 'candidate-checkout-failed';
}

async function awaitCandidate(
  job: RecoveryJob,
  pass: RecoveryPass,
): Promise<StepResult> {
  const sandboxId = candidateOf(pass);
  await assertWorktreeRecoveryGuardHeld(job.guard, sandboxId);
  let detail: SandboxDetail;
  try {
    detail = await job.deps.core.getSandbox(job.coreAccountId, sandboxId);
  } catch (error) {
    if (error instanceof WorktreeJobGuardError) throw error;
    if (
      error instanceof CoreApiError &&
      error.code !== CORE_CONTRACT_VIOLATION &&
      error.status === 404
    ) {
      return blockRecovery(job, pass, failedBlock('candidate-lost'));
    }
    log.warn('cloud worktree recovery could not read its candidate', {
      worktreeId: job.worktreeId,
      status: error instanceof CoreApiError ? error.status : null,
      error: errorMessage(error),
    });
    return WAIT;
  }
  if (detail.status === 'DELETED') {
    return blockRecovery(job, pass, failedBlock('candidate-lost'));
  }
  if (detail.status === 'FAILED') {
    return blockRecovery(job, pass, failedBlock('candidate-failed'));
  }
  const failedMount = detail.projectMounts.find(
    (mount) => mount.status === 'FAILED',
  );
  if (failedMount !== undefined) {
    log.warn('cloud worktree recovery candidate mount failed', {
      worktreeId: job.worktreeId,
      code: failedMount.errorCode,
    });
    return blockRecovery(
      job,
      pass,
      failedBlock(
        pass.progress.source.kind !== 'checkpoint' &&
          mountFailureReason(failedMount.errorCode) ===
            'candidate-checkout-failed'
          ? 'base-unavailable'
          : mountFailureReason(failedMount.errorCode),
      ),
    );
  }
  const settled =
    (detail.status === 'READY' || detail.status === 'STOPPED') &&
    detail.projectMounts.every((mount) => mount.status === 'READY');
  if (!settled) return WAIT;
  const mounts = candidateMounts(job, pass, detail);
  const [root] = pass.repositories;
  const rootMount = root === undefined ? undefined : mounts?.[root.externalId];
  if (mounts === null || rootMount === undefined) {
    return blockRecovery(job, pass, failedBlock('candidate-mount-unknown'));
  }
  const repositorySetups = Object.fromEntries(
    pass.repositories.map((repository) => [
      repository.externalId,
      setupFromSandbox(detail, mounts[repository.externalId]),
    ]),
  );
  await persist(job, pass, {
    ...pass.progress,
    candidate: {
      ...pass.progress.candidate,
      mounts,
      repositorySetups,
      setup: aggregateRepositorySetup(Object.values(repositorySetups)),
    },
  });
  return CONTINUE;
}

function candidateMounts(
  job: RecoveryJob,
  pass: RecoveryPass,
  detail: SandboxDetail,
): Record<string, string> | null {
  const mounts: Record<string, string> = {};
  for (const repository of pass.repositories) {
    const { mountPath } = sourceOf(job, pass, repository);
    let mount: string | null = null;
    if (mountPath === null) {
      if (pass.repositories.length === 1) mount = singleUserOwnedMount(detail);
    } else {
      const found = mountAtPath(detail, mountPath);
      if (found?.refreshPolicy === 'USER_OWNED') mount = found.externalId;
    }
    if (mount === null) return null;
    mounts[repository.externalId] = mount;
  }
  return new Set(Object.values(mounts)).size === pass.repositories.length
    ? mounts
    : null;
}

async function readCandidateLife(
  job: RecoveryJob,
  sandboxId: string,
): Promise<'lost' | 'alive' | 'unreadable'> {
  await assertWorktreeRecoveryGuardHeld(job.guard, sandboxId);
  try {
    const detail = await job.deps.core.getSandbox(job.coreAccountId, sandboxId);
    return detail.status === 'DELETED' ||
      (detail.status === 'FAILED' &&
        detail.errorCode === 'SANDBOX_RECOVERY_NEEDED')
      ? 'lost'
      : 'alive';
  } catch (error) {
    if (error instanceof WorktreeJobGuardError) throw error;
    if (
      error instanceof CoreApiError &&
      error.code !== CORE_CONTRACT_VIOLATION &&
      error.status === 404
    ) {
      return 'lost';
    }
    log.warn('cloud worktree recovery could not read its candidate', {
      worktreeId: job.worktreeId,
      status: error instanceof CoreApiError ? error.status : null,
      error: errorMessage(error),
    });
    return 'unreadable';
  }
}

async function maintenanceSession(
  job: RecoveryJob,
  pass: RecoveryPass,
): Promise<StepResult> {
  const sandboxId = candidateOf(pass);
  switch (await readCandidateLife(job, sandboxId)) {
    case 'lost':
      return blockRecovery(job, pass, failedBlock('candidate-lost'));
    case 'unreadable':
      return WAIT;
    case 'alive':
      break;
  }
  const facts = await readWorktreeSessionStartFacts(job.worktreeId);
  if (facts === null) return waitUntilLater(job, pass, REPLAY_BACKOFF_MS);
  const key = worktreeRecoverySessionIdempotencyKey(
    job.worktreeExternalId,
    job.guard.sandboxRevision,
  );
  const recorded = pass.claims.find(
    (claim) => readWorktreeGitSessionClaimKey(claim) === key,
  );
  const token =
    recorded ??
    createCloudProvisioningClaim({ kind: 'worktree-git-session', key });
  if (recorded === undefined) {
    await recordIntent(job, pass, 'session', key, { addClaims: [token] });
  } else {
    await recordIntent(job, pass, 'session', key);
  }
  let sessionId: string;
  try {
    sessionId = await startWorktreeRecoverySession(job.guard, {
      key,
      candidateSandboxId: sandboxId,
      facts,
    });
  } catch (error) {
    if (!(error instanceof WorktreeGitSessionError)) throw error;
    switch (error.reason) {
      case 'start-rejected':
        return blockRecovery(
          job,
          pass,
          failedBlock('maintenance-session-rejected'),
          pass.progress,
          { settleClaims: [token] },
        );
      case 'stale-guard':
        throw new WorktreeJobGuardError();
      default:
        return waitUntilLater(job, pass, REPLAY_BACKOFF_MS);
    }
  }
  const written = await writeWorktreeRecoveryProgress(
    job.guard,
    {
      ...pass.progress,
      pendingIntent: undefined,
      nextAttemptAt: undefined,
      candidate: {
        ...pass.progress.candidate,
        maintenanceSessionId: sessionId,
      },
    },
    { settleClaims: [token] },
  );
  if (!written) {
    if (
      !(await stillGuardedByClaim(job, token)) &&
      !(await retireWorktreeGitSession(job.worktreeId, sessionId, token))
    ) {
      await deleteUnownedSession(job, sessionId);
    }
    throw new WorktreeJobGuardError();
  }
  return CONTINUE;
}

type CandidateStatusRead =
  | { readonly kind: 'read'; readonly status: CoreGitStatus }
  | { readonly kind: 'step'; readonly result: StepResult };

async function readCandidateStatus(
  job: RecoveryJob,
  pass: RecoveryPass,
): Promise<CandidateStatusRead> {
  const sandboxId = candidateOf(pass);
  const sessionId = maintenanceOf(pass);
  for (const wake of [false, true]) {
    await assertWorktreeRecoveryGuardHeld(job.guard, sandboxId);
    if (wake) {
      switch (await readCandidateLife(job, sandboxId)) {
        case 'lost':
          return {
            kind: 'step',
            result: await blockRecovery(
              job,
              pass,
              failedBlock('candidate-lost'),
            ),
          };
        case 'unreadable':
          return { kind: 'step', result: WAIT };
        case 'alive':
          break;
      }
    }
    try {
      const status = await job.deps.core.getSessionGitStatus(
        job.coreAccountId,
        sessionId,
        { key: 'cloud', wake },
      );
      if (status.sandboxId !== sandboxId) {
        log.warn('cloud worktree recovery sampled another sandbox', {
          worktreeId: job.worktreeId,
          sandboxId: status.sandboxId,
        });
        return { kind: 'step', result: WAIT };
      }
      return { kind: 'read', status };
    } catch (error) {
      if (error instanceof WorktreeJobGuardError) throw error;
      const code = error instanceof CoreApiError ? (error.code ?? null) : null;
      if (
        !wake &&
        error instanceof CoreApiError &&
        error.status === 409 &&
        code !== null &&
        ASLEEP_CODES.has(code)
      ) {
        continue;
      }
      if (
        transientCoreError(error) ||
        (code !== null && BUSY_CODES.has(code))
      ) {
        log.warn('cloud worktree recovery candidate status unavailable', {
          worktreeId: job.worktreeId,
          code,
          error: errorMessage(error),
        });
        return { kind: 'step', result: WAIT };
      }
      return {
        kind: 'step',
        result: await blockRecovery(
          job,
          pass,
          failedBlock('candidate-status-refused'),
        ),
      };
    }
  }
  return { kind: 'step', result: WAIT };
}

type CandidateObservation =
  | {
      readonly kind: 'observed';
      readonly observation: CloudWorktreeRecoveryObservation;
    }
  | { readonly kind: 'step'; readonly result: StepResult };

async function observeCandidate(
  job: RecoveryJob,
  pass: RecoveryPass,
): Promise<CandidateObservation> {
  const read = await readCandidateStatus(job, pass);
  if (read.kind === 'step') return read;
  const mounts = pass.progress.candidate.mounts ?? {};
  const repositories: Record<
    string,
    CloudWorktreeRecoveryObservation['repositories'][string]
  > = {};
  for (const repository of pass.repositories) {
    const block = async (reason: string): Promise<CandidateObservation> => ({
      kind: 'step',
      result: await blockRecovery(
        job,
        pass,
        failedBlock(reason, repository.externalId),
      ),
    });
    const repoId = mounts[repository.externalId];
    const entry =
      repoId === undefined
        ? undefined
        : read.status.repositories.find(
            (candidate) => candidate.repoId === repoId,
          );
    if (entry === undefined) return block('candidate-checkout-missing');
    if (entry.state === 'ERROR') {
      if (NOT_READY_GIT_CODES.has(entry.error.code)) {
        return { kind: 'step', result: WAIT };
      }
      return block(
        MISSING_CHECKOUT_CODES.has(entry.error.code)
          ? 'candidate-checkout-missing'
          : 'candidate-status-failed',
      );
    }
    if (entry.headSha === null || !COMMIT_SHA.test(entry.headSha)) {
      return block('candidate-head-unborn');
    }
    if (entry.branch !== null && !isCoreGitBranchName(entry.branch)) {
      return block('candidate-branch-unreadable');
    }
    repositories[repository.externalId] = {
      headSha: entry.headSha,
      branch: entry.branch,
      upstream:
        entry.upstream !== null && entry.upstream.length <= 512
          ? entry.upstream
          : null,
      dirty: entry.dirty,
    };
  }
  return {
    kind: 'observed',
    observation: { generation: read.status.generation, repositories },
  };
}

async function sampleCandidate(
  job: RecoveryJob,
  pass: RecoveryPass,
): Promise<StepResult> {
  const observed = await observeCandidate(job, pass);
  if (observed.kind === 'step') return observed.result;
  if (pass.progress.source.kind === 'checkpoint') {
    const dirty = Object.entries(observed.observation.repositories).find(
      ([, repository]) => repository.dirty,
    );
    if (dirty !== undefined) {
      return blockRecovery(job, pass, failedBlock('candidate-dirty', dirty[0]));
    }
  }
  await persist(job, pass, {
    ...pass.progress,
    sample: observed.observation,
  });
  return CONTINUE;
}

function restoreKey(
  job: RecoveryJob,
  repository: RecoveryRepository,
  sub: number,
): string {
  return `restore:${job.worktreeExternalId}:r${job.guard.sandboxRevision}:${repository.externalId}:d${sub}`;
}

function restorePins(
  job: RecoveryJob,
  pass: RecoveryPass,
  repository: RecoveryRepository,
): {
  readonly sessionId: string;
  readonly candidateId: string;
  readonly repoId: string;
  readonly receipt: CloudWorktreeCheckpointReceiptV1;
  readonly sampled: {
    readonly headSha: string;
    readonly branch: string | null;
  };
} {
  const { sample, candidate } = pass.progress;
  const { receipt } = sourceOf(job, pass, repository);
  const sampled = sample?.repositories[repository.externalId];
  const repoId = candidate.mounts?.[repository.externalId];
  if (receipt === null || sampled === undefined || repoId === undefined) {
    throw new Error('Cloud worktree recovery restore is not pinned.');
  }
  return {
    sessionId: maintenanceOf(pass),
    candidateId: candidateOf(pass),
    repoId,
    receipt,
    sampled,
  };
}

function withRestore(
  pass: RecoveryPass,
  repository: RecoveryRepository,
  restore: CloudWorktreeRecoveryRestoreProgress,
): Readonly<Record<string, CloudWorktreeRecoveryRestoreProgress>> {
  return { ...pass.progress.restores, [repository.externalId]: restore };
}

async function restoreRepository(
  job: RecoveryJob,
  pass: RecoveryPass,
  repository: RecoveryRepository,
): Promise<StepResult> {
  const entry = pass.progress.restores?.[repository.externalId] ?? { sub: 1 };
  let answer: { readonly operation: CoreGitOperation } | StepResult;
  if (entry.operationId === undefined) {
    answer = await dispatchRestore(job, pass, repository, entry);
  } else {
    answer = await pollRestore(job, pass, repository, entry.operationId);
  }
  if ('next' in answer) return answer;
  return settleRestore(job, pass, repository, entry, answer.operation);
}

async function dispatchRestore(
  job: RecoveryJob,
  pass: RecoveryPass,
  repository: RecoveryRepository,
  entry: CloudWorktreeRecoveryRestoreProgress,
): Promise<{ readonly operation: CoreGitOperation } | StepResult> {
  const pins = restorePins(job, pass, repository);
  const key = restoreKey(job, repository, entry.sub);
  if (pass.progress.pendingIntent?.idempotencyKey !== key) {
    await persist(job, pass, {
      ...pass.progress,
      pendingIntent: { kind: 'restore', idempotencyKey: key },
      restores: withRestore(pass, repository, entry),
    });
  }
  await assertWorktreeRecoveryGuardHeld(job.guard, pins.candidateId);
  const now = job.deps.now().getTime();
  let operation: CoreGitOperation;
  try {
    operation = await job.deps.core.postSessionGitRestoreCheckpoint(
      job.coreAccountId,
      pins.sessionId,
      key,
      {
        repoId: pins.repoId,
        expectedHeadSha: pins.sampled.headSha,
        expectedBranch: pins.sampled.branch,
        expectedCheckpointSha: pins.receipt.checkpointSha,
        sourceSandboxId: pins.receipt.sourceSandboxId,
      },
      {
        wake: false,
        waitMs: Math.max(
          0,
          Math.min(MAX_GIT_WAIT_MS, job.deadlineMs - now - 1_000),
        ),
      },
    );
  } catch (error) {
    return restoreDispatchFailed(job, pass, repository, error);
  }
  if (
    operation.type !== 'RESTORE_CHECKPOINT' ||
    operation.sandboxId !== pins.candidateId ||
    operation.repoId !== pins.repoId
  ) {
    log.error('cloud worktree recovery restore answered another operation', {
      worktreeId: job.worktreeId,
      operationId: operation.id,
    });
    return retireCandidateAndBlock(
      job,
      pass,
      'restore-outcome-unknown',
      repository.externalId,
    );
  }
  await persist(job, pass, {
    ...pass.progress,
    pendingIntent: undefined,
    nextAttemptAt: undefined,
    restores: withRestore(pass, repository, {
      ...entry,
      operationId: operation.id,
    }),
  });
  return { operation };
}

async function restoreDispatchFailed(
  job: RecoveryJob,
  pass: RecoveryPass,
  repository: RecoveryRepository,
  error: unknown,
): Promise<StepResult> {
  if (error instanceof WorktreeJobGuardError) throw error;
  const code = error instanceof CoreApiError ? (error.code ?? null) : null;
  const status = error instanceof CoreApiError ? error.status : 0;
  log.warn('cloud worktree recovery restore not acknowledged', {
    worktreeId: job.worktreeId,
    status,
    code,
    error: errorMessage(error),
  });
  if (code === NETWORK_GATE_CODE) {
    return blockRecovery(
      job,
      pass,
      recoveryBlock('cloud-worktree-checkpoint-disabled', 'network-disabled', {
        repositoryId: repository.externalId,
      }),
    );
  }
  if (status === 409 && code !== null && BUSY_CODES.has(code)) {
    return waitUntilLater(job, pass, busyRetryAfterMs(error));
  }
  if (status === 409 && code !== null && ASLEEP_CODES.has(code)) {
    if (pass.progress.cancelRequested === true) {
      await persist(job, pass, { ...pass.progress, pendingIntent: undefined });
      return CONTINUE;
    }
    const observed = await observeCandidate(job, pass);
    if (observed.kind === 'step') return observed.result;
    return waitUntilLater(job, pass, REPLAY_BACKOFF_MS);
  }
  if (transientCoreError(error)) {
    return waitUntilLater(job, pass, REPLAY_BACKOFF_MS);
  }
  return blockRestoreRefusal(job, pass, repository, code, undefined);
}

async function pollRestore(
  job: RecoveryJob,
  pass: RecoveryPass,
  repository: RecoveryRepository,
  operationId: string,
): Promise<{ readonly operation: CoreGitOperation } | StepResult> {
  const pins = restorePins(job, pass, repository);
  try {
    return {
      operation: await job.deps.core.getSessionGitOperation(
        job.coreAccountId,
        pins.sessionId,
        operationId,
        { key: 'cloud', repoId: pins.repoId },
      ),
    };
  } catch (error) {
    if (error instanceof WorktreeJobGuardError) throw error;
    if (
      error instanceof CoreApiError &&
      error.code !== CORE_CONTRACT_VIOLATION &&
      error.status === 404
    ) {
      return retireCandidateAndBlock(
        job,
        pass,
        'restore-outcome-unknown',
        repository.externalId,
      );
    }
    log.warn('cloud worktree recovery restore poll failed', {
      worktreeId: job.worktreeId,
      operationId,
      status: error instanceof CoreApiError ? error.status : null,
      error: errorMessage(error),
    });
    return WAIT;
  }
}

async function blockRestoreRefusal(
  job: RecoveryJob,
  pass: RecoveryPass,
  repository: RecoveryRepository,
  code: string | null,
  operation: CoreGitOperation | undefined,
): Promise<StepResult> {
  const details = operation?.error?.details ?? {};
  const reason =
    (code === null ? undefined : RESTORE_REFUSAL_REASONS[code]) ??
    'restore-refused';
  const block =
    code !== null && CHECKPOINT_MISSING_CODES.has(code)
      ? recoveryBlock('cloud-worktree-checkpoint-missing', reason, {
          repositoryId: repository.externalId,
          choices: CANCEL_ONLY,
        })
      : failedBlock(
          reason,
          repository.externalId,
          readCloudWorktreeErrorDetails({
            actualHead: details.actual_head,
            actualBranch: details.actual_branch,
          }) ?? undefined,
        );
  return blockRecovery(job, pass, block, withoutRestore(pass, repository));
}

function withoutRestore(
  pass: RecoveryPass,
  repository: RecoveryRepository,
): CloudWorktreeRecoveryProgressV1 {
  const restores = Object.fromEntries(
    Object.entries(pass.progress.restores ?? {}).filter(
      ([id]) => id !== repository.externalId,
    ),
  );
  return { ...pass.progress, restores };
}

async function settleRestore(
  job: RecoveryJob,
  pass: RecoveryPass,
  repository: RecoveryRepository,
  entry: CloudWorktreeRecoveryRestoreProgress,
  operation: CoreGitOperation,
): Promise<StepResult> {
  const unknown = (): Promise<StepResult> =>
    retireCandidateAndBlock(
      job,
      pass,
      'restore-outcome-unknown',
      repository.externalId,
    );
  switch (operation.status) {
    case 'QUEUED':
    case 'STARTING':
    case 'RUNNING':
      return WAIT;
    case 'CANCELLED':
    case 'TIMED_OUT':
      return unknown();
    case 'FAILED': {
      const code = operation.error?.code ?? null;
      log.warn('cloud worktree recovery restore failed', {
        worktreeId: job.worktreeId,
        operationId: operation.id,
        code,
      });
      if (code !== null && NEVER_RAN_CODES.has(code)) {
        await persist(job, pass, {
          ...pass.progress,
          pendingIntent: undefined,
          restores: withRestore(pass, repository, { sub: entry.sub + 1 }),
        });
        return waitUntilLater(job, pass, BUSY_BACKOFF_MS);
      }
      if (code === NETWORK_GATE_CODE) {
        return blockRecovery(
          job,
          pass,
          recoveryBlock(
            'cloud-worktree-checkpoint-disabled',
            'network-disabled',
            {
              repositoryId: repository.externalId,
            },
          ),
          withoutRestore(pass, repository),
        );
      }
      if (code !== null && RESTORE_REFUSAL_REASONS[code] !== undefined) {
        return blockRestoreRefusal(job, pass, repository, code, operation);
      }
      return unknown();
    }
    case 'SUCCEEDED':
      break;
  }
  const pins = restorePins(job, pass, repository);
  const { result } = operation;
  if (
    result === null ||
    result.type !== 'RESTORE_CHECKPOINT' ||
    parseCloudWorktreeCheckpointReceipt({
      ...pins.receipt,
      ref: result.ref,
    }) === null ||
    operation.sandboxId !== pins.candidateId ||
    operation.repoId !== pins.repoId ||
    result.checkpointSha !== pins.receipt.checkpointSha ||
    result.headSha !== pins.receipt.headSha ||
    result.branch !== pins.receipt.branch
  ) {
    log.error('cloud worktree recovery restore receipt does not match', {
      worktreeId: job.worktreeId,
      operationId: operation.id,
    });
    return unknown();
  }
  await persist(job, pass, {
    ...pass.progress,
    pendingIntent: undefined,
    nextAttemptAt: undefined,
    restores: withRestore(pass, repository, { ...entry, outcome: 'RESTORED' }),
  });
  log.info('cloud worktree recovery restored a checkpoint', {
    worktreeId: job.worktreeId,
    revision: job.guard.sandboxRevision,
    operationId: operation.id,
  });
  return CONTINUE;
}

async function verifyCandidate(
  job: RecoveryJob,
  pass: RecoveryPass,
): Promise<StepResult> {
  const observed = await observeCandidate(job, pass);
  if (observed.kind === 'step') return observed.result;
  if (pass.progress.source.kind === 'checkpoint') {
    for (const repository of pass.repositories) {
      const { receipt } = sourceOf(job, pass, repository);
      const actual = observed.observation.repositories[repository.externalId];
      if (
        receipt === null ||
        actual === undefined ||
        actual.headSha !== receipt.headSha ||
        actual.branch !== receipt.branch
      ) {
        return retireCandidateAndBlock(
          job,
          pass,
          'restore-verification-failed',
          repository.externalId,
        );
      }
    }
  }
  await persist(job, pass, {
    ...pass.progress,
    verified: observed.observation,
  });
  return CONTINUE;
}

async function applyHostPorts(
  job: RecoveryJob,
  pass: RecoveryPass,
): Promise<StepResult> {
  const sandboxId = candidateOf(pass);
  await recordIntent(job, pass, 'ports', `ports:${candidateName(job)}`);
  const applied = await convergeWorktreeSandboxDesiredHostPorts({
    workspaceId: job.workspaceId,
    frozenPorts: job.spec.ports,
    declare: async (ports) => {
      await assertWorktreeRecoveryGuardHeld(job.guard, sandboxId);
      await job.deps.core.updateSandboxPorts(
        job.coreAccountId,
        sandboxId,
        ports === null ? null : [...ports],
      );
    },
  });
  await persist(job, pass, {
    ...pass.progress,
    pendingIntent: undefined,
    portsApplied: true,
    appliedHostPorts: applied.ports,
  });
  return CONTINUE;
}

async function deleteRetired(
  job: RecoveryJob,
  retired: {
    readonly retiredSandboxId: string | null;
    readonly retiredSessionId: string | null;
  },
): Promise<void> {
  if (retired.retiredSessionId !== null) {
    try {
      await job.deps.core.deleteAgentSession(
        job.coreAccountId,
        retired.retiredSessionId,
      );
    } catch (error) {
      log.warn('retired cloud worktree control session not deleted', {
        worktreeId: job.worktreeId,
        sessionId: retired.retiredSessionId,
        error: errorMessage(error),
      });
    }
  }
  if (retired.retiredSandboxId !== null) {
    try {
      await job.deps.core.deleteSandbox(
        job.coreAccountId,
        retired.retiredSandboxId,
      );
    } catch (error) {
      log.warn('retired cloud worktree sandbox not deleted', {
        worktreeId: job.worktreeId,
        sandboxId: retired.retiredSandboxId,
        error: errorMessage(error),
      });
    }
  }
}

async function hostPortsMoved(
  tx: Prisma.TransactionClient,
  workspaceId: number,
  progress: CloudWorktreeRecoveryProgressV1,
): Promise<boolean> {
  if (progress.appliedHostPorts === undefined) return false;
  const project = await tx.cloudWorkspace.findUnique({
    where: { id: workspaceId },
    select: { hostModeEnabled: true, hostPorts: true },
  });
  return (
    project !== null &&
    !hostPortsEqual(effectiveHostPorts(project), progress.appliedHostPorts)
  );
}

async function cutover(
  job: RecoveryJob,
  pass: RecoveryPass,
): Promise<StepResult> {
  const { verified, candidate } = pass.progress;
  const sandboxId = candidateOf(pass);
  const sessionId = maintenanceOf(pass);
  if (verified === undefined) throw new WorktreeJobGuardError();
  const repositories = pass.repositories.map((repository) => {
    const observed = verified.repositories[repository.externalId];
    const repoId = candidate.mounts?.[repository.externalId];
    if (observed === undefined || repoId === undefined) {
      throw new Error('Cloud worktree recovery cutover is not verified.');
    }
    return {
      worktreeRepositoryId: repository.id,
      coreRepoId: repoId,
      headSha: observed.headSha,
      branchName: observed.branch,
      upstreamRef: observed.upstream,
    };
  });
  const retired = await prisma.$transaction(async (tx) => {
    await lockCloudWorkspace(tx, job.workspaceId);
    if (await hostPortsMoved(tx, job.workspaceId, pass.progress)) {
      return 'ports-moved' as const;
    }
    await lockCloudWorktree(tx, job.worktreeId, job.workspaceId);
    return completeWorktreeRecoveryCutoverLocked(tx, job.guard, {
      candidateSandboxId: sandboxId,
      maintenanceSessionId: sessionId,
      generation: verified.generation,
      repositories,
    });
  });
  if (retired === 'ports-moved') {
    await persist(job, pass, {
      ...pass.progress,
      portsApplied: undefined,
      appliedHostPorts: undefined,
    });
    return CONTINUE;
  }
  if (retired === null) return lifecycleRefusal(job);
  log.info('cloud worktree recovered', {
    worktreeId: job.worktreeId,
    revision: job.guard.sandboxRevision,
    attempt: pass.progress.attempt,
    source: pass.progress.source.kind,
    sandboxId,
  });
  await deleteRetired(job, retired);
  return { next: 'recovered' };
}

async function lifecycleRefusal(job: RecoveryJob): Promise<StepResult> {
  const current = await readPass(job);
  if (current === null) return SUPERSEDED;
  if (current.progress.cancelRequested === true) return CONTINUE;
  const row = await prisma.cloudWorktree.findUnique({
    where: { id: job.worktreeId },
    select: {
      archivedAt: true,
      cloudWorkspace: { select: { archivedAt: true, purgedAt: true } },
    },
  });
  if (
    row !== null &&
    row.cloudWorkspace.purgedAt === null &&
    (row.cloudWorkspace.archivedAt !== null || row.archivedAt !== null)
  ) {
    return blockRecovery(
      job,
      current,
      recoveryBlock('cloud-worktree-archived', 'project-archived', {
        choices: CANCEL_ONLY,
      }),
    );
  }
  return SUPERSEDED;
}

async function cancelStep(
  job: RecoveryJob,
  pass: RecoveryPass,
): Promise<StepResult> {
  const { progress } = pass;
  const cancelRequestedAt =
    progress.cancelRequestedAt ?? job.deps.now().toISOString();
  if (progress.cancelRequestedAt === undefined) {
    await persist(job, pass, { ...progress, cancelRequestedAt });
  }
  const quiet =
    job.deps.now().getTime() - Date.parse(cancelRequestedAt) >
    WORKTREE_PURGE_QUIET_WINDOW_MS;
  const sessionKey = worktreeRecoverySessionIdempotencyKey(
    job.worktreeExternalId,
    job.guard.sandboxRevision,
  );
  const sessionTokens = pass.claims.filter(
    (token) => readWorktreeGitSessionClaimKey(token) === sessionKey,
  );
  if (sessionTokens.length > 0) {
    try {
      const found = await job.deps.core.findAgentSessionByClientIdempotencyKey(
        job.coreAccountId,
        sessionKey,
      );
      await persist(
        job,
        pass,
        {
          ...pass.progress,
          ...(pass.progress.pendingIntent?.kind === 'session'
            ? { pendingIntent: undefined }
            : {}),
          candidate: {
            ...pass.progress.candidate,
            maintenanceSessionId: found.id,
          },
        },
        { settleClaims: sessionTokens },
      );
    } catch (error) {
      if (error instanceof WorktreeJobGuardError) throw error;
      if (
        quiet &&
        error instanceof CoreApiError &&
        error.status === 404 &&
        error.code === 'AGENT_SESSION_NOT_FOUND'
      ) {
        await persist(
          job,
          pass,
          { ...pass.progress, pendingIntent: undefined },
          { settleClaims: sessionTokens },
        );
      } else {
        return waitUntilLater(job, pass, REPLAY_BACKOFF_MS);
      }
    }
  }
  if (progress.candidate.sandboxId !== undefined) {
    for (const repository of pass.repositories) {
      const entry = progress.restores?.[repository.externalId];
      if (entry === undefined || entry.outcome !== undefined) continue;
      const answer =
        entry.operationId === undefined
          ? progress.pendingIntent?.kind === 'restore'
            ? await dispatchRestore(job, pass, repository, entry)
            : null
          : await pollRestore(job, pass, repository, entry.operationId);
      if (answer === null) continue;
      if ('next' in answer) {
        if (answer.next === 'superseded') return answer;
        return answer.next === 'wait' || answer.next === 'pending'
          ? WAIT
          : CONTINUE;
      }
      if (!isTerminal(answer.operation)) return WAIT;
      await persist(job, pass, {
        ...pass.progress,
        pendingIntent: undefined,
        restores: withRestore(pass, repository, {
          ...entry,
          outcome: undefined,
          operationId: undefined,
        }),
      });
    }
  } else if (
    progress.pendingIntent?.kind === 'create' ||
    pass.claims.some(
      (claim) => readSandboxClaimRevision(claim) === job.guard.sandboxRevision,
    )
  ) {
    let found: string | null;
    try {
      found = await findCandidateByName(job);
    } catch {
      return waitUntilLater(job, pass, REPLAY_BACKOFF_MS);
    }
    if (found === null && !quiet)
      return waitUntilLater(job, pass, REPLAY_BACKOFF_MS);
    if (found === null) {
      const tokens = pass.claims.filter(
        (claim) =>
          readSandboxClaimRevision(claim) === job.guard.sandboxRevision,
      );
      await persist(
        job,
        pass,
        { ...pass.progress, pendingIntent: undefined },
        { settleClaims: tokens },
      );
    }
    if (found !== null) {
      const token = pass.claims.find(
        (claim) =>
          readSandboxClaimRevision(claim) === job.guard.sandboxRevision,
      );
      await persist(
        job,
        pass,
        {
          ...pass.progress,
          pendingIntent: undefined,
          candidate: { ...pass.progress.candidate, sandboxId: found },
        },
        token === undefined ? undefined : { settleClaims: [token] },
      );
    }
  }
  const ended = await prisma.$transaction(async (tx) => {
    await lockCloudWorkspace(tx, job.workspaceId);
    await lockCloudWorktree(tx, job.worktreeId, job.workspaceId);
    return finishWorktreeRecoveryCancelLocked(tx, job.guard);
  });
  if (ended === null) throw new WorktreeJobGuardError();
  for (const sandboxId of ended.retiredSandboxIds) {
    await stopRetiredSandbox(job, job.coreAccountId, sandboxId);
  }
  log.info('cloud worktree recovery cancelled', {
    worktreeId: job.worktreeId,
    revision: job.guard.sandboxRevision,
  });
  return { next: 'cancelled' };
}

function isTerminal(operation: CoreGitOperation): boolean {
  return (
    operation.status !== 'QUEUED' &&
    operation.status !== 'STARTING' &&
    operation.status !== 'RUNNING'
  );
}

async function findCandidateByName(job: RecoveryJob): Promise<string | null> {
  const name = candidateName(job);
  try {
    const sandboxes = await job.deps.core.listSandboxes(job.coreAccountId);
    const found = sandboxes.find(
      (sandbox) => sandbox.name === name && sandbox.status !== 'DELETED',
    );
    return found?.externalId ?? null;
  } catch (error) {
    log.warn('cloud worktree recovery could not look up its candidate', {
      worktreeId: job.worktreeId,
      error: errorMessage(error),
    });
    throw error;
  }
}

async function jobFor(
  deps: CloudWorktreeRecoveryDependencies,
  worktreeId: number,
  guard: WorktreeJobGuard,
  deadlineMs: number,
): Promise<RecoveryJob | null> {
  const context = await readWorktreeContext(worktreeId);
  if (context === null) return null;
  const recovery = await readCloudWorktreeRecoverySpec(prisma, worktreeId);
  if (recovery === null) return null;
  const { spec, mountPaths } = recovery;
  return {
    deps,
    worktreeId,
    worktreeExternalId: context.externalId,
    workspaceId: context.workspaceId,
    workspaceExternalId: context.workspaceExternalId,
    accountId: context.accountId,
    ownerUserId: context.ownerUserId,
    coreAccountId: context.coreAccountId,
    spec,
    mountPaths,
    deadlineMs,
    guard,
    renewedAt: deps.now().getTime(),
  };
}

export async function advanceCloudWorktreeRecoveryJob(
  deps: CloudWorktreeRecoveryDependencies,
  worktreeId: number,
  options: { readonly deadlineMs: number; readonly guard: WorktreeJobGuard },
): Promise<CloudWorktreeRecoveryOutcome> {
  if (options.guard.worktreeId !== worktreeId) {
    throw new Error('A worktree job guard was minted for another worktree.');
  }
  const job = await jobFor(deps, worktreeId, options.guard, options.deadlineMs);
  if (job === null) return { kind: 'superseded' };
  return runRecovery(job, { respectBackoff: false });
}

export async function resumeCloudWorktreeRecoveryJob(
  deps: CloudWorktreeRecoveryDependencies,
  worktreeId: number,
  options: { readonly deadlineMs: number; readonly respectBackoff?: boolean },
): Promise<CloudWorktreeRecoveryOutcome> {
  const row = await prisma.cloudWorktree.findUnique({
    where: { id: worktreeId },
    select: { recoveryProgress: true, purgedAt: true, archivedAt: true },
  });
  if (row === null || row.purgedAt !== null || row.archivedAt !== null) {
    return { kind: 'superseded' };
  }
  if (row.recoveryProgress === null) return { kind: 'superseded' };
  let lease: Awaited<ReturnType<typeof acquireWorktreeJobLease>>;
  try {
    lease = await acquireWorktreeJobLease(
      worktreeId,
      deps.now(),
      WORKTREE_JOB_LEASE_MS,
    );
  } catch (error) {
    if (
      error instanceof CloudWorktreeError ||
      error instanceof CloudNotFoundError
    ) {
      return { kind: 'superseded' };
    }
    throw error;
  }
  if (!('token' in lease)) return { kind: 'pending' };
  try {
    const job = await jobFor(deps, worktreeId, lease.guard, options.deadlineMs);
    if (job === null) return { kind: 'superseded' };
    return await runRecovery(job, {
      respectBackoff: options.respectBackoff ?? true,
    });
  } finally {
    await releaseLease(worktreeId, lease.token);
  }
}

export interface CloudWorktreeRecoveryStart {
  readonly userId: number;
  readonly worktreeExternalId: string;
  readonly source: CloudWorktreeRecoverySource;
  readonly expectedRevision: number;
  readonly branchName?: string;
}

function validStart(input: CloudWorktreeRecoveryStart): void {
  if (
    !CLOUD_WORKTREE_RECOVERY_SOURCES.includes(input.source) ||
    !Number.isSafeInteger(input.expectedRevision) ||
    input.expectedRevision < 0
  ) {
    throw new CloudWorktreeError('cloud-worktree-request-invalid');
  }
  if (input.branchName !== undefined) {
    if (input.source !== 'pushed-branch') {
      throw new CloudWorktreeError('cloud-worktree-request-invalid', {
        details: { reason: 'branch-only-for-pushed-branch' },
      });
    }
    if (
      typeof input.branchName !== 'string' ||
      !isGitBranchName(input.branchName)
    ) {
      throw new CloudWorktreeError('cloud-worktree-branch-invalid');
    }
  }
}

function branchRefusal(reason: string): CloudWorktreeError {
  return new CloudWorktreeError('cloud-worktree-branch-invalid', {
    details: { reason },
  });
}

async function readPushedBranchHead(
  deps: CloudWorktreeRecoveryDependencies,
  userId: number,
  repository: { readonly ownerLogin: string; readonly repoName: string },
  branchName: string,
): Promise<GitHubBranchHead> {
  const access = await deps.connection.requireGitHubCloudAccess(userId);
  let head: GitHubBranchHead | null;
  try {
    head = await deps.github.getBranchHead(
      access.accessToken,
      repository.ownerLogin,
      repository.repoName,
      branchName,
    );
  } catch (error) {
    if (!(error instanceof GitHubApiError)) throw error;
    switch (error.kind) {
      case 'unauthorized':
        await deps.connection.markGitHubCloudNeedsReauth(
          userId,
          access.generation,
          'github-401',
        );
        throw new GitHubCloudConnectionError('github-cloud-needs-reauth');
      case 'rate-limited':
        throw new GitHubCloudConnectionError('github-rate-limited');
      case 'forbidden':
      case 'not-found':
        throw branchRefusal('branch-not-found');
      default:
        throw new GitHubCloudConnectionError('github-unavailable');
    }
  }
  if (head === null) throw branchRefusal('branch-not-found');
  if (!COMMIT_SHA.test(head.commitSha) || !isGitBranchName(head.name)) {
    throw branchRefusal('branch-unsupported');
  }
  return head;
}

type OwnedRow = NonNullable<Awaited<ReturnType<typeof readOwnedWorktreeRow>>>;

async function resolveSource(
  deps: CloudWorktreeRecoveryDependencies,
  input: CloudWorktreeRecoveryStart,
  row: OwnedRow,
): Promise<CloudWorktreeRecoveryStoredSource> {
  const spec = (await readCloudWorktreeRecoverySpec(prisma, row.id))?.spec;
  if (spec === undefined || spec.mounts.length !== row.repositories.length) {
    throw new Error('Cloud worktree provisioning spec is unreadable.');
  }
  const single = row.repositories.length === 1;
  const branches = new Map<number, string>();
  if (input.source === 'pushed-branch') {
    for (const repository of row.repositories) {
      const branchName =
        input.branchName ?? readOriginUpstreamBranch(repository.upstreamRef);
      if (branchName === null) throw branchRefusal('branch-unsupported');
      branches.set(repository.id, branchName);
    }
  }
  const repositories: Record<string, CloudWorktreeRecoveryRepositorySource> =
    {};
  for (const repository of row.repositories) {
    const project = repository.cloudWorkspaceRepository;
    const mount = spec.mounts.find(
      (candidate) =>
        candidate.workspaceRepositoryExternalId === project.externalId,
    );
    if (mount === undefined) {
      throw new Error('Cloud worktree provisioning spec is unreadable.');
    }
    let base: CloudWorktreeRecoveryBase = {
      baseRef: mount.checkout.baseRef,
      baseSha: mount.checkout.baseSha,
    };
    let receipt: CloudWorktreeCheckpointReceiptV1 | null = null;
    const branchName = branches.get(repository.id);
    if (input.source === 'checkpoint') {
      receipt = parseCloudWorktreeCheckpointReceipt(
        repository.lastCheckpointReceipt,
      );
      if (receipt === null) {
        throw new CloudWorktreeError('cloud-worktree-checkpoint-missing', {
          details: { reason: 'no-checkpoint' },
        });
      }
    } else if (branchName !== undefined) {
      const head = await readPushedBranchHead(
        deps,
        input.userId,
        project,
        branchName,
      );
      base = { baseRef: head.name, baseSha: head.commitSha };
    }
    repositories[repository.externalId] = {
      templateProjectId: mount.templateProjectId,
      mountPath: single
        ? null
        : repositoryMountPath(repository.mountPath ?? project.subdirectoryName),
      base,
      receipt,
    };
  }
  const [only] = row.repositories;
  const entry = only === undefined ? undefined : repositories[only.externalId];
  if (!single || only === undefined || entry === undefined) {
    return { version: 2, kind: input.source, repositories };
  }
  if (entry.receipt !== null) {
    return {
      kind: 'checkpoint',
      base: entry.base,
      receipts: { [only.externalId]: entry.receipt },
    };
  }
  return input.source === 'pushed-branch'
    ? { kind: 'pushed-branch', base: entry.base }
    : { kind: 'base', base: entry.base };
}

function sameSource(
  progress: CloudWorktreeRecoveryProgressV1,
  input: CloudWorktreeRecoveryStart,
): boolean {
  const { source } = progress;
  if (source.kind !== input.source) return false;
  if (input.branchName === undefined || source.kind !== 'pushed-branch') {
    return true;
  }
  const bases =
    'version' in source
      ? Object.values(source.repositories).map((entry) => entry.base)
      : [source.base];
  return bases.every((base) => base.baseRef === input.branchName);
}

function startRefusal(
  reason: Exclude<
    Awaited<ReturnType<typeof beginWorktreeRecoveryLocked>>,
    { kind: 'started' }
  >,
  now: Date,
): Error {
  switch (reason.reason) {
    case 'not-found':
      return new CloudNotFoundError('worktree not found');
    case 'archived':
      return new CloudWorktreeError('cloud-worktree-archived');
    case 'stale-revision':
      return cloudWorktreeChanged();
    case 'in-progress':
      return new CloudWorktreeError('cloud-worktree-recovery-in-progress');
    case 'not-needed':
      return new CloudWorktreeError('cloud-worktree-request-invalid', {
        details: { reason: 'recovery-not-needed' },
      });
    case 'not-recoverable':
      return new CloudWorktreeError('cloud-worktree-request-invalid', {
        details: { reason: 'not-recoverable' },
      });
    case 'busy':
      return new CloudWorktreeError('cloud-worktree-recovery-in-progress', {
        retryAfterSeconds:
          reason.busyUntil === undefined
            ? undefined
            : Math.max(
                1,
                Math.ceil((reason.busyUntil.getTime() - now.getTime()) / 1_000),
              ),
      });
    case 'sends-in-flight':
      return new CloudWorktreeError('cloud-worktree-recovery-sends-in-flight');
  }
}

export async function startCloudWorktreeRecoveryJob(
  deps: CloudWorktreeRecoveryDependencies,
  input: CloudWorktreeRecoveryStart,
): Promise<CloudWorktreeRecoveryOutcome> {
  validStart(input);
  const row = await readOwnedWorktreeRow(
    input.userId,
    input.worktreeExternalId,
  );
  if (row === null) throw new CloudNotFoundError('worktree not found');
  const deadlineMs = deps.now().getTime() + CLOUD_WORKTREE_RECOVERY_BUDGET_MS;
  if (row.recoveryProgress !== null) {
    const progress = parseCloudWorktreeRecoveryProgress(row.recoveryProgress);
    if (progress === null || !sameSource(progress, input)) {
      throw new CloudWorktreeError('cloud-worktree-recovery-in-progress');
    }
    return resumeCloudWorktreeRecoveryJob(deps, row.id, {
      deadlineMs,
      respectBackoff: false,
    });
  }
  if (row.archivedAt !== null || row.cloudWorkspace.archivedAt !== null) {
    throw new CloudWorktreeError('cloud-worktree-archived');
  }
  if (row.sandboxRecoveryNeededAt === null) {
    throw new CloudWorktreeError('cloud-worktree-request-invalid', {
      details: { reason: 'recovery-not-needed' },
    });
  }
  if (row.lifecycleRevision !== input.expectedRevision) {
    throw cloudWorktreeChanged();
  }
  await assertWorktreeComputeFundable(
    input.userId,
    row.cloudWorkspace.ownerOrganization,
  );
  const source = await resolveSource(deps, input, row);
  const now = deps.now();
  const started = await prisma.$transaction(async (tx) => {
    await lockCloudWorkspace(tx, row.cloudWorkspaceId);
    await lockCloudWorktree(tx, row.id, row.cloudWorkspaceId);
    return beginWorktreeRecoveryLocked(tx, row.id, {
      userId: input.userId,
      expectedLifecycleRevision: input.expectedRevision,
      source,
      now,
      ttlMs: WORKTREE_JOB_LEASE_MS,
    });
  });
  if (started.kind === 'refused') throw startRefusal(started, now);
  log.info('cloud worktree recovery started', {
    worktreeId: row.id,
    source: source.kind,
    revision: started.guard.sandboxRevision,
  });
  try {
    const job = await jobFor(deps, row.id, started.guard, deadlineMs);
    if (job === null) return { kind: 'superseded' };
    return await runRecovery(job, { respectBackoff: false });
  } finally {
    await releaseLease(row.id, started.token);
  }
}

export interface CloudWorktreeRecoveryChoiceRequest {
  readonly userId: number;
  readonly worktreeExternalId: string;
  readonly expectedRevision: number;
  readonly choice: CloudWorktreeRecoveryChoice;
}

function assertRetryOffered(recoveryProgress: unknown): void {
  const block = parseCloudWorktreeRecoveryProgress(recoveryProgress)?.block;
  if (block !== undefined && !block.choices.includes('retry')) {
    throw new CloudWorktreeError(block.code, {
      details: { reason: 'retry-not-offered' },
    });
  }
}

export async function chooseCloudWorktreeRecoveryJob(
  deps: CloudWorktreeRecoveryDependencies,
  input: CloudWorktreeRecoveryChoiceRequest,
): Promise<CloudWorktreeRecoveryOutcome> {
  if (
    (input.choice !== 'retry' && input.choice !== 'cancel') ||
    !Number.isSafeInteger(input.expectedRevision) ||
    input.expectedRevision < 0
  ) {
    throw new CloudWorktreeError('cloud-worktree-request-invalid');
  }
  const row = await readOwnedWorktreeRow(
    input.userId,
    input.worktreeExternalId,
  );
  if (row === null) throw new CloudNotFoundError('worktree not found');
  const deadlineMs = deps.now().getTime() + CLOUD_WORKTREE_RECOVERY_BUDGET_MS;
  if (input.choice === 'cancel') {
    const requested = await requestWorktreeRecoveryCancel({
      userId: input.userId,
      worktreeId: row.id,
      expectedLifecycleRevision: input.expectedRevision,
      now: deps.now(),
    });
    switch (requested) {
      case 'not-found':
        throw new CloudNotFoundError('worktree not found');
      case 'not-running':
      case 'stale-revision':
        throw cloudWorktreeChanged();
      case 'requested':
        return resumeCloudWorktreeRecoveryJob(deps, row.id, {
          deadlineMs,
          respectBackoff: false,
        });
    }
  }
  if (row.lifecycleRevision !== input.expectedRevision) {
    throw cloudWorktreeChanged();
  }
  assertRetryOffered(row.recoveryProgress);
  await assertWorktreeComputeFundable(
    input.userId,
    row.cloudWorkspace.ownerOrganization,
  );
  const now = deps.now();
  const lease = await acquireWorktreeJobLease(
    row.id,
    now,
    WORKTREE_JOB_LEASE_MS,
  );
  if (!('token' in lease)) {
    throw new CloudWorktreeError('cloud-worktree-recovery-in-progress', {
      retryAfterSeconds: Math.max(
        1,
        Math.ceil((lease.busyUntil.getTime() - now.getTime()) / 1_000),
      ),
    });
  }
  try {
    const restarted = await prisma.$transaction(async (tx) => {
      await lockCloudWorktree(tx, row.id, null);
      return restartWorktreeRecoveryAttemptLocked(tx, lease.guard);
    });
    if (restarted === null) throw cloudWorktreeChanged();
    const job = await jobFor(deps, row.id, restarted.guard, deadlineMs);
    if (job === null) return { kind: 'superseded' };
    for (const sandboxId of restarted.retiredSandboxIds) {
      await stopRetiredSandbox(job, job.coreAccountId, sandboxId);
    }
    log.info('cloud worktree recovery retried', {
      worktreeId: row.id,
      revision: restarted.guard.sandboxRevision,
    });
    return await runRecovery(job, { respectBackoff: false });
  } finally {
    await releaseLease(row.id, lease.token);
  }
}
