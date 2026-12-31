import {
  CORE_CONTRACT_VIOLATION,
  CoreApiError,
  type CoreFacade,
} from '@/lib/agentic-core/core-facade';
import type { CoreGitOperation, CoreGitStatus } from '@/lib/agentic-core/types';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import type { WorkspaceOwnerOrganizationRef } from '@/lib/work-owner/verified-work-owner';
import { CloudNotFoundError } from './cloud-errors';
import { lockCloudWorkspace } from './cloud-workspace-lock';
import {
  CLOUD_WORKTREE_ARCHIVE_ISOLATION_UNAVAILABLE_MESSAGE,
  resolveArchiveSafety,
} from './cloud-worktree-archive-safety';
import type {
  ArchiveSafetyResult,
  CloudWorktreeArchiveSafetyPort,
} from './cloud-worktree-archive-safety-contract';
import {
  isCoreGitBranchName,
  readCloudWorktreeErrorDetails,
  type CloudWorktreeArchiveBlockDto,
  type CloudWorktreeErrorCode,
  type CloudWorktreeErrorDetails,
} from './cloud-worktree-contracts';
import {
  CLOUD_WORKTREE_ERROR_COPY,
  CloudWorktreeError,
  cloudWorktreeChanged,
} from './cloud-worktree-errors';
import {
  ensureWorktreeGitSession,
  readWorktreeGitSession,
  WorktreeGitSessionError,
  WorktreeGitSessionStartWithheldError,
} from './cloud-worktree-git-session';
import {
  parseCloudWorktreeArchiveProgress,
  WORKTREE_EXECUTION_CLAIM_ABANDONED_MS,
  WORKTREE_JOB_LEASE_MS,
  WorktreeJobGuardError,
  type CloudWorktreeArchiveCheckpointProgress,
  type CloudWorktreeArchiveIntentKind,
  type CloudWorktreeArchiveProgressV1,
  type CloudWorktreeArchiveSample,
  type CloudWorktreeArchiveStep,
  type WorktreeJobGuard,
} from './cloud-worktree-jobs';
import {
  parseCloudWorktreeCheckpointReceipt,
  type CloudWorktreeCheckpointReceiptV1,
} from './cloud-worktree-spec';
import {
  acquireWorktreeJobLease,
  assertWorktreeNotCombiningLocked,
  assertWorktreeJobGuardHeld,
  cancelWorktreeArchiveLocked,
  completeWorktreeArchiveLocked,
  establishWorktreeJobLocked,
  isWorktreeArchiveAttemptLive,
  lockCloudWorktree,
  readOwnedWorktreeRow,
  reapAbandonedWorktreeExecutionClaims,
  recordCheckpointReceipt,
  recordWorktreeArchiveDiscard,
  releaseWorktreeJobLease,
  renewWorktreeJobLease,
  restartWorktreeArchiveAttemptLocked,
  writeWorktreeArchiveProgress,
  type OwnedWorktreeRow,
} from './cloud-worktree-store';
import { reconcileWorktreeSetup } from './cloud-worktree-setup';
import { projectWorktreeSetup } from './cloud-worktree-setup-status';

const log = loggerFor('cloud-worktree-archive');

export const CLOUD_WORKTREE_ARCHIVE_BUDGET_MS = 20_000;
const POLL_INTERVAL_MS = 1_000;
const REPLAY_BACKOFF_MS = 5_000;
const BUSY_BACKOFF_MS = 5_000;
const FAILED_SANDBOX_BACKOFF_MS = 30_000;
const MAX_RESAMPLES = 2;
const MAX_GIT_WAIT_MS = 25_000;
const MAX_PASSES = 200;

const NOT_READY_GIT_CODES: ReadonlySet<string> = new Set([
  'GIT_REPOSITORY_NOT_READY',
  'SANDBOX_NOT_READY',
]);
const BUSY_CODES: ReadonlySet<string> = new Set([
  'SANDBOX_LEASE_CONFLICT',
  'SANDBOX_COMMAND_TERMINATION_PENDING',
  'SANDBOX_GITHUB_AUTH_CONFLICT',
  'ARCHIVE_FENCE_DRAINING',
]);
const ASLEEP_CODES: ReadonlySet<string> = new Set([
  'SANDBOX_NOT_READY',
  'SANDBOX_STOPPING',
]);
const NETWORK_GATE_CODE = 'SANDBOX_GIT_NETWORK_OPERATIONS_DISABLED';
const COMMIT_SHA = /^[0-9a-f]{40}$/;

const RUNNING_SESSION_STATUSES: ReadonlySet<string> = new Set([
  'STARTING',
  'RUNNING',
  'CANCELLING',
]);
const QUEUED_SESSION_STATUSES: ReadonlySet<string> = new Set([
  'QUEUED',
  'CONTINUE_REQUESTED',
]);

export type CloudWorktreeArchiveCorePort = Pick<
  CoreFacade,
  | 'getSandbox'
  | 'stopSandbox'
  | 'teardownSandbox'
  | 'getSandboxCommand'
  | 'getSessionGitStatus'
  | 'postSessionGitCheckpoint'
  | 'getSessionGitOperation'
  | 'getAgentSession'
  | 'interruptAgentSessionTurn'
>;

export interface CloudWorktreeArchiveDependencies {
  readonly core: CloudWorktreeArchiveCorePort;
  readonly archiveSafety?: CloudWorktreeArchiveSafetyPort;
  readonly assertArchiveWakeFundable?: (
    userId: number,
    ownerOrganization: WorkspaceOwnerOrganizationRef | null,
  ) => Promise<void>;
  readonly now: () => Date;
  readonly sleep?: (ms: number) => Promise<void>;
}

export type CloudWorktreeArchiveChoice =
  | 'retry'
  | 'discard'
  | 'cancel'
  | 'wake';

const ARCHIVE_CHOICES: readonly CloudWorktreeArchiveChoice[] = [
  'retry',
  'discard',
  'cancel',
  'wake',
];

export type CloudWorktreeArchiveOutcome =
  | { readonly kind: 'archived' }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'blocked' }
  | { readonly kind: 'pending' }
  | { readonly kind: 'superseded' };

interface ArchiveJob {
  readonly deps: CloudWorktreeArchiveDependencies;
  readonly safety: CloudWorktreeArchiveSafetyPort;
  readonly worktreeId: number;
  readonly worktreeExternalId: string;
  readonly workspaceId: number;
  readonly coreAccountId: string;
  readonly userId: number;
  readonly deadlineMs: number;
  guard: WorktreeJobGuard;
  renewedAt: number;
}

interface ArchiveRepository {
  readonly id: number;
  readonly externalId: string;
  readonly coreRepoId: string | null;
}

interface ArchivePass {
  step: CloudWorktreeArchiveStep;
  progress: CloudWorktreeArchiveProgressV1;
  readonly repositories: readonly ArchiveRepository[];
}

type StepResult =
  | { readonly next: 'continue' }
  | { readonly next: 'wait' }
  | { readonly next: 'pending' }
  | { readonly next: 'blocked' }
  | { readonly next: 'archived' }
  | { readonly next: 'cancelled' }
  | { readonly next: 'superseded' };

const CONTINUE: StepResult = { next: 'continue' };
const WAIT: StepResult = { next: 'wait' };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sandboxOf(job: ArchiveJob): string {
  const sandboxId = job.guard.coreSandboxId;
  if (sandboxId === null) throw new WorktreeJobGuardError();
  return sandboxId;
}

async function sleepFor(
  deps: CloudWorktreeArchiveDependencies,
  ms: number,
): Promise<void> {
  if (deps.sleep !== undefined) {
    await deps.sleep(ms);
    return;
  }
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

async function keepLease(job: ArchiveJob): Promise<boolean> {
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

function checkpointKey(
  job: ArchiveJob,
  repository: ArchiveRepository,
  sub: number,
): string {
  return `checkpoint:${job.worktreeExternalId}:${job.guard.attempt}:${repository.externalId}:d${sub}`;
}

function intentKey(
  job: ArchiveJob,
  kind: CloudWorktreeArchiveIntentKind,
): string {
  return `${kind}:${job.worktreeExternalId}:${job.guard.attempt}`;
}

async function persist(
  job: ArchiveJob,
  pass: ArchivePass,
  step: CloudWorktreeArchiveStep,
  progress: CloudWorktreeArchiveProgressV1,
): Promise<void> {
  if (!(await writeWorktreeArchiveProgress(job.guard, step, progress))) {
    throw new WorktreeJobGuardError();
  }
  pass.step = step;
  pass.progress = progress;
}

async function recordIntent(
  job: ArchiveJob,
  pass: ArchivePass,
  kind: CloudWorktreeArchiveIntentKind,
  idempotencyKey: string,
): Promise<void> {
  const current = pass.progress.pendingIntent;
  if (current?.kind === kind && current.idempotencyKey === idempotencyKey) {
    return;
  }
  await persist(job, pass, pass.step, {
    ...pass.progress,
    pendingIntent: { kind, idempotencyKey },
  });
}

async function waitUntilLater(
  job: ArchiveJob,
  pass: ArchivePass,
  ms: number,
): Promise<StepResult> {
  await persist(job, pass, pass.step, {
    ...pass.progress,
    nextAttemptAt: new Date(job.deps.now().getTime() + ms).toISOString(),
  });
  return { next: 'pending' };
}

function withoutRepository<T>(
  record: Readonly<Record<string, T>> | undefined,
  repositoryId: string,
): Readonly<Record<string, T>> {
  return Object.fromEntries(
    Object.entries(record ?? {}).filter(([id]) => id !== repositoryId),
  );
}

function checkpointUnsettled(
  progress: CloudWorktreeArchiveProgressV1,
): boolean {
  return (
    progress.pendingIntent?.kind === 'checkpoint' ||
    Object.keys(progress.operationIds ?? {}).length > 0
  );
}

async function readPass(job: ArchiveJob): Promise<ArchivePass | null> {
  const row = await prisma.cloudWorktree.findUnique({
    where: { id: job.worktreeId },
    include: { repositories: { orderBy: { id: 'asc' } } },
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
    row.state !== 'ARCHIVING' ||
    row.archiveStep === null
  ) {
    return null;
  }
  const progress = parseCloudWorktreeArchiveProgress(row.archiveProgress);
  if (progress === null || progress.attempt !== guard.attempt) {
    throw new Error('Cloud worktree archive progress is unreadable.');
  }
  return {
    step: row.archiveStep,
    progress,
    repositories: row.repositories.map((repository) => ({
      id: repository.id,
      externalId: repository.externalId,
      coreRepoId: repository.coreRepoId,
    })),
  };
}

async function runArchive(
  job: ArchiveJob,
  options: { readonly respectBackoff: boolean },
): Promise<CloudWorktreeArchiveOutcome> {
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
        case 'archived':
          return { kind: 'archived' };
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

async function advanceStep(
  job: ArchiveJob,
  pass: ArchivePass,
): Promise<StepResult> {
  const { progress } = pass;
  if (
    checkpointUnsettled(progress) &&
    (progress.block !== undefined || progress.cancelRequested === true)
  ) {
    return settleOutstandingCheckpoint(job, pass);
  }
  if (
    progress.cancelRequested === true &&
    isCancellableStep(pass.step) &&
    !checkpointUnsettled(progress)
  ) {
    return cancelArchive(job, pass);
  }
  if (progress.block !== undefined) return { next: 'blocked' };
  switch (pass.step) {
    case 'FENCED':
      return fencedStep(job, pass);
    case 'CHECKPOINTING':
      return checkpointingStep(job, pass);
    case 'CHECKPOINT_BLOCKED':
      return { next: 'blocked' };
    case 'TEARDOWN':
      return teardownStep(job, pass);
    case 'STOPPING':
      return stoppingStep(job, pass);
  }
}

function isCancellableStep(step: CloudWorktreeArchiveStep): boolean {
  return (
    step === 'FENCED' ||
    step === 'CHECKPOINTING' ||
    step === 'CHECKPOINT_BLOCKED'
  );
}

type ArchiveBlockChoices = CloudWorktreeArchiveBlockDto['choices'];

const BEFORE_TEARDOWN_CHOICES: ArchiveBlockChoices = [
  'retry',
  'discard',
  'cancel',
];
const AFTER_TEARDOWN_CHOICES: ArchiveBlockChoices = ['retry', 'discard'];

function archiveBlock(
  code: CloudWorktreeErrorCode,
  choices: ArchiveBlockChoices,
  options: {
    readonly repositoryId?: string | null;
    readonly reason?: string;
    readonly details?: CloudWorktreeErrorDetails;
    readonly message?: string;
  } = {},
): CloudWorktreeArchiveBlockDto {
  return {
    code,
    repositoryId: options.repositoryId ?? null,
    message: options.message ?? CLOUD_WORKTREE_ERROR_COPY[code],
    retryable: choices.includes('retry'),
    details: readCloudWorktreeErrorDetails({
      ...options.details,
      ...(options.reason === undefined ? {} : { reason: options.reason }),
    }),
    choices: [...choices],
  };
}

function checkpointBlock(
  reason: string,
  repositoryId: string | null,
  details?: CloudWorktreeErrorDetails,
): CloudWorktreeArchiveBlockDto {
  return archiveBlock(
    'cloud-worktree-checkpoint-blocked',
    BEFORE_TEARDOWN_CHOICES,
    {
      repositoryId,
      reason,
      ...(details === undefined ? {} : { details }),
    },
  );
}

function fenceLostBlock(afterTeardown: boolean): CloudWorktreeArchiveBlockDto {
  return archiveBlock(
    'cloud-worktree-archive-isolation-unavailable',
    afterTeardown ? AFTER_TEARDOWN_CHOICES : BEFORE_TEARDOWN_CHOICES,
    { reason: 'fence-lost' },
  );
}

function safetyBlock(
  result: Extract<ArchiveSafetyResult, { kind: 'blocked' }>,
): CloudWorktreeArchiveBlockDto {
  if (result.code === 'cloud-worktree-checkpoint-lfs-unsupported') {
    return archiveBlock(result.code, BEFORE_TEARDOWN_CHOICES);
  }
  return archiveBlock(
    'cloud-worktree-archive-isolation-unavailable',
    ['discard', 'cancel'],
    { message: CLOUD_WORKTREE_ARCHIVE_ISOLATION_UNAVAILABLE_MESSAGE },
  );
}

const WAKE_REQUIRED_BLOCK = (): CloudWorktreeArchiveBlockDto =>
  archiveBlock('cloud-worktree-wake-required', ['wake', 'discard', 'cancel']);

const SANDBOX_LOST_BLOCK = (): CloudWorktreeArchiveBlockDto =>
  archiveBlock('cloud-worktree-recovery-needed', ['discard', 'cancel'], {
    reason: 'sandbox-lost',
  });

async function blockArchive(
  job: ArchiveJob,
  pass: ArchivePass,
  block: CloudWorktreeArchiveBlockDto,
  step: CloudWorktreeArchiveStep = 'CHECKPOINT_BLOCKED',
): Promise<StepResult> {
  const { pendingIntent } = pass.progress;
  await persist(job, pass, step, {
    ...pass.progress,
    pendingIntent:
      pendingIntent?.kind === 'checkpoint' ? pendingIntent : undefined,
    nextAttemptAt: undefined,
    block,
  });
  log.warn('cloud worktree archive blocked', {
    worktreeId: job.worktreeId,
    attempt: job.guard.attempt,
    step,
    code: block.code,
    reason: block.details?.reason ?? null,
    checkpointUnsettled: checkpointUnsettled(pass.progress),
  });
  return pass.progress.cancelRequested === true
    ? CONTINUE
    : { next: 'blocked' };
}

function withoutCheckpointIntent(pass: ArchivePass): ArchivePass {
  return pass.progress.pendingIntent?.kind === 'checkpoint'
    ? { ...pass, progress: { ...pass.progress, pendingIntent: undefined } }
    : pass;
}

async function fencedStep(
  job: ArchiveJob,
  pass: ArchivePass,
): Promise<StepResult> {
  const { progress } = pass;
  if (progress.quiescedAt === undefined) return quiesce(job, pass);
  if (progress.discarded === true) {
    await persist(job, pass, 'TEARDOWN', progress);
    return CONTINUE;
  }
  if (progress.sample === undefined) return sampleCheckout(job, pass);
  if (progress.safety === undefined) return acquireFence(job, pass);
  if (progress.safety.providerSessionId !== progress.sample.generation) {
    return renewFenceAndResample(job, pass, null);
  }
  await persist(job, pass, 'CHECKPOINTING', {
    ...progress,
    pendingIntent: undefined,
  });
  return CONTINUE;
}

interface WorktreeSession {
  readonly sessionId: string;
  readonly unstartedContinuation: boolean;
}

async function listWorktreeSessions(
  worktreeId: number,
): Promise<readonly WorktreeSession[]> {
  const chats = await prisma.cloudChat.findMany({
    where: { cloudWorktreeId: worktreeId },
    select: {
      id: true,
      coreAgentSessionId: true,
      continuedFromCoreSessionId: true,
      streamAfter: true,
    },
  });
  const history =
    chats.length === 0
      ? []
      : await prisma.cloudChatCoreSession.findMany({
          where: { chatId: { in: chats.map((chat) => chat.id) } },
          select: {
            coreAgentSessionId: true,
            corePurgedAt: true,
            successorKind: true,
            successorCoreAgentSessionId: true,
          },
        });
  const rebound = new Set(
    history.flatMap((row) =>
      row.successorKind === 'RECOVERY_REBIND' &&
      row.successorCoreAgentSessionId !== null
        ? [row.successorCoreAgentSessionId]
        : [],
    ),
  );
  const sessions = new Map<string, WorktreeSession>();
  for (const chat of chats) {
    if (chat.coreAgentSessionId === '') continue;
    sessions.set(chat.coreAgentSessionId, {
      sessionId: chat.coreAgentSessionId,
      unstartedContinuation:
        chat.continuedFromCoreSessionId != null &&
        chat.streamAfter == null &&
        !rebound.has(chat.coreAgentSessionId),
    });
  }
  for (const row of history) {
    if (row.corePurgedAt !== null) continue;
    if (!sessions.has(row.coreAgentSessionId)) {
      sessions.set(row.coreAgentSessionId, {
        sessionId: row.coreAgentSessionId,
        unstartedContinuation: false,
      });
    }
  }
  return [...sessions.values()];
}

async function interruptSessionTurn(
  job: ArchiveJob,
  sessionId: string,
  turnId: string,
): Promise<void> {
  await assertWorktreeJobGuardHeld(job.guard);
  try {
    await job.deps.core.interruptAgentSessionTurn(
      job.coreAccountId,
      sessionId,
      turnId,
    );
  } catch (error) {
    log.warn('cloud worktree archive interrupt unresolved', {
      worktreeId: job.worktreeId,
      sessionId,
      error: errorMessage(error),
    });
  }
}

async function quietSessions(
  job: ArchiveJob,
  sessions: readonly WorktreeSession[],
): Promise<boolean> {
  let quiet = true;
  for (const session of sessions) {
    let detail: Awaited<
      ReturnType<CloudWorktreeArchiveCorePort['getAgentSession']>
    >;
    try {
      detail = await job.deps.core.getAgentSession(
        job.coreAccountId,
        session.sessionId,
      );
    } catch (error) {
      if (error instanceof CoreApiError && error.status === 404) continue;
      log.warn('cloud worktree archive could not read a session', {
        worktreeId: job.worktreeId,
        sessionId: session.sessionId,
        error: errorMessage(error),
      });
      quiet = false;
      continue;
    }
    if (detail.activeTurnId !== undefined) {
      await interruptSessionTurn(job, session.sessionId, detail.activeTurnId);
      quiet = false;
      continue;
    }
    const status = detail.status.toUpperCase();
    if (RUNNING_SESSION_STATUSES.has(status)) {
      quiet = false;
    } else if (
      QUEUED_SESSION_STATUSES.has(status) &&
      !session.unstartedContinuation &&
      !neverTookAMessage(status, detail)
    ) {
      quiet = false;
    }
  }
  return quiet;
}

function neverTookAMessage(
  status: string,
  detail: Awaited<ReturnType<CloudWorktreeArchiveCorePort['getAgentSession']>>,
): boolean {
  return (
    status === 'QUEUED' &&
    detail.activeTurnId === undefined &&
    detail.messageCount === 0 &&
    detail.workflowRunId === null
  );
}

async function quiesce(
  job: ArchiveJob,
  pass: ArchivePass,
): Promise<StepResult> {
  await recordIntent(job, pass, 'interrupt', intentKey(job, 'interrupt'));
  await quietSessions(job, await listWorktreeSessions(job.worktreeId));
  const row = await readOwnedWorktreeRow(job.userId, job.worktreeExternalId);
  if (row === null) return { next: 'superseded' };
  let setupOutcome;
  try {
    setupOutcome = await reconcileWorktreeSetup(job.deps.core, row);
  } catch (error) {
    if (error instanceof WorktreeJobGuardError) throw error;
    log.warn('cloud worktree archive setup reconciliation deferred', {
      worktreeId: job.worktreeId,
      status: error instanceof CoreApiError ? error.status : null,
    });
    return WAIT;
  }
  const reconciled = await readOwnedWorktreeRow(
    job.userId,
    job.worktreeExternalId,
  );
  if (reconciled === null) return { next: 'superseded' };
  const setupUnresolved = [
    'pending',
    'running',
    'stopping',
    'blocked',
  ].includes(projectWorktreeSetup(reconciled)?.status ?? '');
  const setupBlock =
    setupOutcome === undefined
      ? null
      : setupOutcome === 'sandbox-lost'
        ? SANDBOX_LOST_BLOCK()
        : checkpointBlock('sandbox-failed', null);
  if (setupUnresolved) {
    if (setupBlock !== null && pass.progress.discarded !== true)
      return blockArchive(job, pass, setupBlock, 'FENCED');
    return WAIT;
  }
  const claims = await reapAbandonedWorktreeExecutionClaims(job.guard, {
    now: job.deps.now(),
    ttlMs: WORKTREE_EXECUTION_CLAIM_ABANDONED_MS,
  });
  if (claims === null) return { next: 'superseded' };
  for (const claim of claims.reaped) {
    log.warn('cloud worktree archive reaped an abandoned claim', {
      worktreeId: job.worktreeId,
      claimId: claim.id,
      kind: claim.kind,
      admittedAt: claim.admittedAt,
      dispatchedAt: claim.dispatchedAt,
    });
  }
  if (setupBlock !== null && pass.progress.discarded !== true)
    return blockArchive(job, pass, setupBlock, 'FENCED');
  if (claims.remaining > 0) return WAIT;
  if (!(await quietSessions(job, await listWorktreeSessions(job.worktreeId)))) {
    return WAIT;
  }
  await persist(job, pass, 'FENCED', {
    ...pass.progress,
    pendingIntent: undefined,
    quiescedAt: job.deps.now().toISOString(),
  });
  return CONTINUE;
}

type SandboxLife =
  | 'running'
  | 'asleep'
  | 'stopping'
  | 'lost'
  | 'failed'
  | 'starting'
  | 'unknown';

async function readSandboxLife(job: ArchiveJob): Promise<SandboxLife> {
  let detail: Awaited<ReturnType<CloudWorktreeArchiveCorePort['getSandbox']>>;
  try {
    detail = await job.deps.core.getSandbox(job.coreAccountId, sandboxOf(job));
  } catch (error) {
    if (error instanceof WorktreeJobGuardError) throw error;
    if (error instanceof CoreApiError && error.status === 404) return 'lost';
    log.warn('cloud worktree archive could not read its sandbox', {
      worktreeId: job.worktreeId,
      error: errorMessage(error),
    });
    return 'unknown';
  }
  switch (detail.status) {
    case 'DELETED':
      return 'lost';
    case 'FAILED':
      return detail.errorCode === 'SANDBOX_RECOVERY_NEEDED' ? 'lost' : 'failed';
    case 'STOPPED':
      return 'asleep';
    case 'STOPPING':
      return 'stopping';
    case 'READY':
      return 'running';
    default:
      return 'starting';
  }
}

async function archiveGitSession(
  job: ArchiveJob,
  pass: ArchivePass,
): Promise<{ readonly sessionId: string } | StepResult> {
  const recorded = await readWorktreeGitSession(job.worktreeId);
  if (recorded !== null && recorded.sandboxId === job.guard.coreSandboxId) {
    return { sessionId: recorded.sessionId };
  }
  const life = await readSandboxLife(job);
  if (life === 'lost') return blockArchive(job, pass, SANDBOX_LOST_BLOCK());
  if (life === 'failed') {
    return blockArchive(job, pass, checkpointBlock('sandbox-failed', null));
  }
  const consented = pass.progress.wakeConsent === true;
  if (life === 'asleep' && !consented) {
    return blockArchive(job, pass, WAKE_REQUIRED_BLOCK());
  }
  if (life !== 'running' && life !== 'asleep') return WAIT;
  try {
    const session = await ensureWorktreeGitSession(
      job.worktreeId,
      job.guard,
      consented
        ? {}
        : {
            startOnlyIf: async () => (await readSandboxLife(job)) === 'running',
          },
    );
    return { sessionId: session.sessionId };
  } catch (error) {
    if (error instanceof WorktreeGitSessionStartWithheldError) return WAIT;
    if (!(error instanceof WorktreeGitSessionError)) throw error;
    switch (error.reason) {
      case 'start-unresolved':
      case 'account-unavailable':
        return waitUntilLater(job, pass, REPLAY_BACKOFF_MS);
      case 'start-rejected':
        return blockArchive(
          job,
          pass,
          checkpointBlock('git-session-rejected', null),
        );
      case 'stale-guard':
      case 'lost-race':
      case 'no-sandbox':
      case 'not-found':
      case 'not-startable':
        return { next: 'superseded' };
      case 'foreign-guard':
        throw error;
    }
  }
}

type StatusRead =
  | { readonly kind: 'read'; readonly status: CoreGitStatus }
  | { readonly kind: 'asleep' }
  | { readonly kind: 'transient' }
  | { readonly kind: 'refused'; readonly code: string | null };

async function readGitStatus(
  job: ArchiveJob,
  sessionId: string,
  wake: boolean,
  archiveFenceId?: string,
): Promise<StatusRead> {
  await assertWorktreeJobGuardHeld(job.guard);
  try {
    return {
      kind: 'read',
      status: await job.deps.core.getSessionGitStatus(
        job.coreAccountId,
        sessionId,
        { key: 'cloud', wake, archiveFenceId },
      ),
    };
  } catch (error) {
    if (
      !(error instanceof CoreApiError) ||
      error.code === CORE_CONTRACT_VIOLATION
    ) {
      throw error;
    }
    if (
      error.status === 409 &&
      error.code !== undefined &&
      ASLEEP_CODES.has(error.code)
    ) {
      return { kind: 'asleep' };
    }
    if (
      error.status === 0 ||
      error.status === 408 ||
      error.status === 429 ||
      error.status >= 500 ||
      (error.status === 409 &&
        error.code !== undefined &&
        BUSY_CODES.has(error.code))
    ) {
      return { kind: 'transient' };
    }
    return { kind: 'refused', code: error.code ?? null };
  }
}

async function wakeThroughStatus(
  job: ArchiveJob,
  pass: ArchivePass,
  sessionId: string,
): Promise<StatusRead> {
  if (pass.progress.wakeConsent !== true) {
    throw new Error('A worktree is woken only with consent.');
  }
  await recordIntent(job, pass, 'wake', intentKey(job, 'wake'));
  return readGitStatus(job, sessionId, pass.progress.wakeConsent);
}

type SampleResult =
  | { readonly kind: 'sample'; readonly sample: CloudWorktreeArchiveSample }
  | { readonly kind: 'wait' }
  | { readonly kind: 'block'; readonly block: CloudWorktreeArchiveBlockDto };

function sampleOf(
  repositories: readonly ArchiveRepository[],
  status: CoreGitStatus,
): SampleResult {
  const sampled: Record<
    string,
    { readonly headSha: string; readonly branch: string | null }
  > = {};
  for (const repository of repositories) {
    const block = (reason: string): SampleResult => ({
      kind: 'block',
      block: checkpointBlock(reason, repository.externalId),
    });
    if (repository.coreRepoId === null)
      return block('repository-mount-unknown');
    const entry = status.repositories.find(
      (candidate) => candidate.repoId === repository.coreRepoId,
    );
    if (entry === undefined) return block('checkout-missing');
    if (entry.state === 'ERROR') {
      if (NOT_READY_GIT_CODES.has(entry.error.code)) return { kind: 'wait' };
      return block('git-status-failed');
    }
    if (entry.headSha === null) return block('head-unborn');
    if (!COMMIT_SHA.test(entry.headSha)) return block('head-unreadable');
    if (entry.branch !== null && !isCoreGitBranchName(entry.branch)) {
      return block('branch-unreadable');
    }
    sampled[repository.externalId] = {
      headSha: entry.headSha,
      branch: entry.branch,
    };
  }
  return {
    kind: 'sample',
    sample: { generation: status.generation, repositories: sampled },
  };
}

async function sampleCheckout(
  job: ArchiveJob,
  pass: ArchivePass,
): Promise<StepResult> {
  const session = await archiveGitSession(job, pass);
  if ('next' in session) return session;
  const fenceId = ownerFenceId(job, pass);
  let read = await readGitStatus(
    job,
    session.sessionId,
    fenceId !== undefined,
    fenceId,
  );
  if (read.kind === 'asleep' && fenceId === undefined) {
    const life = await readSandboxLife(job);
    if (life === 'lost') return blockArchive(job, pass, SANDBOX_LOST_BLOCK());
    if (life === 'failed') {
      return blockArchive(job, pass, checkpointBlock('sandbox-failed', null));
    }
    if (life !== 'asleep') return WAIT;
    if (pass.progress.wakeConsent !== true) {
      return blockArchive(job, pass, WAKE_REQUIRED_BLOCK());
    }
    read = await wakeThroughStatus(job, pass, session.sessionId);
  }
  switch (read.kind) {
    case 'asleep':
    case 'transient':
      return WAIT;
    case 'refused':
      log.warn('cloud worktree archive git status refused', {
        worktreeId: job.worktreeId,
        code: read.code,
      });
      if ((await readSandboxLife(job)) === 'lost') {
        return blockArchive(job, pass, SANDBOX_LOST_BLOCK());
      }
      return blockArchive(
        job,
        pass,
        checkpointBlock('git-status-refused', null),
      );
    case 'read':
      break;
  }
  if (read.status.sandboxId !== job.guard.coreSandboxId) {
    log.warn('cloud worktree archive sampled another sandbox', {
      worktreeId: job.worktreeId,
      sandboxId: read.status.sandboxId,
    });
    return WAIT;
  }
  const sampled = sampleOf(pass.repositories, read.status);
  if (sampled.kind === 'wait') return WAIT;
  if (sampled.kind === 'block') return blockArchive(job, pass, sampled.block);
  const { safety } = pass.progress;
  await persist(job, pass, 'FENCED', {
    ...pass.progress,
    pendingIntent: undefined,
    gitSessionId: session.sessionId,
    sample: sampled.sample,
    ...(safety !== undefined && fenceId !== undefined
      ? {
          safety: { ...safety, providerSessionId: sampled.sample.generation },
        }
      : {}),
  });
  return CONTINUE;
}

function ownerFenceId(job: ArchiveJob, pass: ArchivePass): string | undefined {
  return job.safety.drainsSandbox === true
    ? pass.progress.safety?.fenceId
    : undefined;
}

async function acquireSafety(
  job: ArchiveJob,
  pass: ArchivePass,
): Promise<
  | ArchiveSafetyResult
  | { readonly kind: 'pending'; readonly retryAfterMs: number }
> {
  await recordIntent(job, pass, 'safety', intentKey(job, 'safety'));
  let result: ArchiveSafetyResult;
  try {
    result = await job.safety.acquire({
      sandboxId: sandboxOf(job),
      archiveAttempt: job.guard.attempt,
      lifecycleRevision: job.guard.lifecycleRevision,
    });
  } catch (error) {
    if (error instanceof WorktreeJobGuardError) throw error;
    log.warn('cloud worktree archive fence not acknowledged', {
      worktreeId: job.worktreeId,
      error: errorMessage(error),
    });
    return { kind: 'pending', retryAfterMs: REPLAY_BACKOFF_MS };
  }
  if (result.kind !== 'blocked') await assertFenceOwner(job, result);
  return result;
}

async function assertFenceOwner(
  job: ArchiveJob,
  fence: { readonly sandboxId: string; readonly fenceId: string },
): Promise<void> {
  try {
    await assertWorktreeJobGuardHeld(job.guard);
  } catch (error) {
    if (
      error instanceof WorktreeJobGuardError &&
      !(await isWorktreeArchiveAttemptLive(job.guard)) &&
      !(await releaseFence(job, fence))
    ) {
      log.error(
        'cloud worktree archive fence of an ended attempt not released',
        {
          worktreeId: job.worktreeId,
          fenceId: fence.fenceId,
        },
      );
    }
    throw error;
  }
}

async function releaseFence(
  job: ArchiveJob,
  fence: { readonly sandboxId: string; readonly fenceId: string },
): Promise<boolean> {
  try {
    await job.safety.release({
      sandboxId: fence.sandboxId,
      fenceId: fence.fenceId,
    });
    return true;
  } catch (error) {
    log.warn('cloud worktree archive fence release deferred', {
      worktreeId: job.worktreeId,
      fenceId: fence.fenceId,
      error: errorMessage(error),
    });
    return false;
  }
}

async function releaseUnansweredFence(
  job: ArchiveJob,
  pass: ArchivePass,
): Promise<boolean> {
  if (
    pass.progress.safety !== undefined ||
    pass.progress.pendingIntent?.kind !== 'safety'
  ) {
    return true;
  }
  const result = await acquireSafety(job, pass);
  if (!('fenceId' in result)) return result.kind === 'blocked';
  return releaseFence(job, result);
}

async function verifyFence(
  job: ArchiveJob,
  safety: NonNullable<CloudWorktreeArchiveProgressV1['safety']>,
): Promise<boolean> {
  try {
    return await job.safety.verifyHeld({
      sandboxId: safety.sandboxId,
      providerSessionId: safety.providerSessionId,
      fenceId: safety.fenceId,
    });
  } catch (error) {
    log.warn('cloud worktree archive fence could not be verified', {
      worktreeId: job.worktreeId,
      error: errorMessage(error),
    });
    return false;
  }
}

async function acquireFence(
  job: ArchiveJob,
  pass: ArchivePass,
): Promise<StepResult> {
  const result = await acquireSafety(job, pass);
  if (result.kind === 'pending') {
    return waitUntilLater(job, pass, result.retryAfterMs);
  }
  if (result.kind === 'blocked') {
    return blockArchive(job, pass, safetyBlock(result));
  }
  if (result.sandboxId !== job.guard.coreSandboxId) {
    await releaseFence(job, result);
    return blockArchive(
      job,
      pass,
      archiveBlock(
        'cloud-worktree-archive-isolation-unavailable',
        ['discard', 'cancel'],
        { reason: 'fence-mismatch' },
      ),
    );
  }
  await persist(job, pass, 'FENCED', {
    ...pass.progress,
    pendingIntent: undefined,
    sample:
      job.safety.drainsSandbox === true ? undefined : pass.progress.sample,
    safety: {
      fenceId: result.fenceId,
      providerSessionId: result.providerSessionId,
      sandboxId: result.sandboxId,
      lfs: result.lfs,
    },
  });
  return CONTINUE;
}

async function renewFenceAndResample(
  job: ArchiveJob,
  pass: ArchivePass,
  repository: {
    readonly externalId: string;
    readonly entry: CloudWorktreeArchiveCheckpointProgress;
    readonly details?: CloudWorktreeErrorDetails;
  } | null,
): Promise<StepResult> {
  const { progress } = pass;
  const resamples = (progress.resamples ?? 0) + 1;
  if (resamples > MAX_RESAMPLES) {
    return blockArchive(
      job,
      {
        ...pass,
        progress: {
          ...progress,
          pendingIntent: undefined,
          operationIds:
            repository === null
              ? progress.operationIds
              : withoutRepository(progress.operationIds, repository.externalId),
        },
      },
      checkpointBlock(
        'checkpoint-drift',
        repository?.externalId ?? null,
        repository?.details,
      ),
    );
  }
  const keepFence = ownerFenceId(job, pass) !== undefined;
  if (progress.safety !== undefined && !keepFence) {
    if (!(await releaseFence(job, progress.safety))) {
      return waitUntilLater(job, pass, REPLAY_BACKOFF_MS);
    }
  }
  await persist(job, pass, 'FENCED', {
    ...progress,
    pendingIntent: undefined,
    safety: keepFence ? progress.safety : undefined,
    sample: undefined,
    resamples,
    ...(repository === null
      ? {}
      : {
          operationIds: withoutRepository(
            progress.operationIds,
            repository.externalId,
          ),
          checkpoints: {
            ...progress.checkpoints,
            [repository.externalId]: {
              ...repository.entry,
              sub: repository.entry.sub + 1,
            },
          },
        }),
  });
  return CONTINUE;
}

async function checkpointingStep(
  job: ArchiveJob,
  pass: ArchivePass,
): Promise<StepResult> {
  for (const repository of pass.repositories) {
    const entry = pass.progress.checkpoints?.[repository.externalId];
    if (entry?.outcome === undefined) {
      return checkpointRepository(job, pass, repository);
    }
  }
  if (!(await fenceHeld(job, pass))) {
    return blockArchive(job, pass, fenceLostBlock(false));
  }
  await persist(job, pass, 'TEARDOWN', {
    ...pass.progress,
    pendingIntent: undefined,
  });
  return CONTINUE;
}

async function fenceHeld(job: ArchiveJob, pass: ArchivePass): Promise<boolean> {
  if (pass.progress.discarded === true) return true;
  const { safety } = pass.progress;
  return safety !== undefined && verifyFence(job, safety);
}

function pinned(
  pass: ArchivePass,
  repository: ArchiveRepository,
): {
  readonly sessionId: string;
  readonly repoId: string;
  readonly sample: CloudWorktreeArchiveSample;
  readonly observed: {
    readonly headSha: string;
    readonly branch: string | null;
  };
  readonly safety: NonNullable<CloudWorktreeArchiveProgressV1['safety']>;
} {
  const { sample, safety, gitSessionId } = pass.progress;
  const observed = sample?.repositories[repository.externalId];
  if (
    sample === undefined ||
    safety === undefined ||
    gitSessionId === undefined ||
    observed === undefined ||
    repository.coreRepoId === null
  ) {
    throw new Error('Cloud worktree archive checkpoint is not pinned.');
  }
  return {
    sessionId: gitSessionId,
    repoId: repository.coreRepoId,
    sample,
    observed,
    safety,
  };
}

async function checkpointRepository(
  job: ArchiveJob,
  pass: ArchivePass,
  repository: ArchiveRepository,
): Promise<StepResult> {
  const entry = pass.progress.checkpoints?.[repository.externalId] ?? {
    sub: 1,
  };
  const operationId = pass.progress.operationIds?.[repository.externalId];
  let answer: { readonly operation: CoreGitOperation } | StepResult;
  if (operationId === undefined) {
    answer = await dispatchCheckpoint(job, pass, repository, entry);
  } else {
    answer = await pollCheckpoint(job, pass, repository, operationId);
  }
  if ('next' in answer) return answer;
  return settleCheckpoint(job, pass, repository, entry, answer.operation);
}

async function dispatchCheckpoint(
  job: ArchiveJob,
  pass: ArchivePass,
  repository: ArchiveRepository,
  entry: CloudWorktreeArchiveCheckpointProgress,
): Promise<{ readonly operation: CoreGitOperation } | StepResult> {
  const facts = pinned(pass, repository);
  const key = checkpointKey(job, repository, entry.sub);
  const intent = pass.progress.pendingIntent;
  const replay = intent?.kind === 'checkpoint' && intent.idempotencyKey === key;
  if (!replay) {
    await persist(job, pass, pass.step, {
      ...pass.progress,
      pendingIntent: { kind: 'checkpoint', idempotencyKey: key },
      checkpoints: {
        ...pass.progress.checkpoints,
        [repository.externalId]: entry,
      },
    });
  }
  await assertWorktreeJobGuardHeld(job.guard);
  if (!replay && !(await verifyFence(job, facts.safety))) {
    return blockArchive(
      job,
      withoutCheckpointIntent(pass),
      fenceLostBlock(false),
    );
  }
  const now = job.deps.now().getTime();
  let operation: CoreGitOperation;
  try {
    operation = await job.deps.core.postSessionGitCheckpoint(
      job.coreAccountId,
      facts.sessionId,
      key,
      {
        repoId: facts.repoId,
        expectedHeadSha: facts.observed.headSha,
        expectedBranch: facts.observed.branch,
        expectedGeneration: facts.sample.generation,
      },
      {
        wake: false,
        waitMs: Math.max(
          0,
          Math.min(MAX_GIT_WAIT_MS, job.deadlineMs - now - 1_000),
        ),
        archiveFenceId: ownerFenceId(job, pass),
      },
    );
  } catch (error) {
    return checkpointDispatchFailed(job, pass, repository, entry, error);
  }
  if (
    operation.type !== 'CHECKPOINT' ||
    operation.sandboxId !== job.guard.coreSandboxId ||
    operation.repoId !== facts.repoId
  ) {
    log.error('cloud worktree archive checkpoint answered another operation', {
      worktreeId: job.worktreeId,
      operationId: operation.id,
    });
  }
  await persist(job, pass, pass.step, {
    ...pass.progress,
    pendingIntent: undefined,
    nextAttemptAt: undefined,
    operationIds: {
      ...pass.progress.operationIds,
      [repository.externalId]: operation.id,
    },
  });
  return { operation };
}

async function checkpointDispatchFailed(
  job: ArchiveJob,
  pass: ArchivePass,
  repository: ArchiveRepository,
  entry: CloudWorktreeArchiveCheckpointProgress,
  error: unknown,
): Promise<StepResult> {
  if (error instanceof WorktreeJobGuardError) throw error;
  const code = error instanceof CoreApiError ? (error.code ?? null) : null;
  const status = error instanceof CoreApiError ? error.status : 0;
  log.warn('cloud worktree archive checkpoint not acknowledged', {
    worktreeId: job.worktreeId,
    status,
    code,
    error: errorMessage(error),
  });
  if (code === NETWORK_GATE_CODE) {
    return blockArchive(
      job,
      withoutCheckpointIntent(pass),
      archiveBlock(
        'cloud-worktree-checkpoint-disabled',
        BEFORE_TEARDOWN_CHOICES,
        {
          repositoryId: repository.externalId,
        },
      ),
    );
  }
  if (status === 409 && code !== null && BUSY_CODES.has(code)) {
    return waitUntilLater(job, pass, busyRetryAfterMs(error));
  }
  if (
    status === 409 &&
    code !== null &&
    (ASLEEP_CODES.has(code) || code === 'SANDBOX_PROVIDER_GENERATION_MISMATCH')
  ) {
    return renewFenceAndResample(job, pass, {
      externalId: repository.externalId,
      entry,
    });
  }
  if (
    !(error instanceof CoreApiError) ||
    code === CORE_CONTRACT_VIOLATION ||
    status === 0 ||
    status === 408 ||
    status === 429 ||
    status >= 500
  ) {
    return waitUntilLater(job, pass, REPLAY_BACKOFF_MS);
  }
  return blockArchive(
    job,
    withoutCheckpointIntent(pass),
    checkpointBlock('checkpoint-refused', repository.externalId),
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

async function pollCheckpoint(
  job: ArchiveJob,
  pass: ArchivePass,
  repository: ArchiveRepository,
  operationId: string,
): Promise<{ readonly operation: CoreGitOperation } | StepResult> {
  const facts = pinned(pass, repository);
  try {
    return {
      operation: await job.deps.core.getSessionGitOperation(
        job.coreAccountId,
        facts.sessionId,
        operationId,
        { key: 'cloud', repoId: facts.repoId },
      ),
    };
  } catch (error) {
    if (
      error instanceof CoreApiError &&
      error.status === 404 &&
      error.code !== CORE_CONTRACT_VIOLATION
    ) {
      return blockArchive(
        job,
        {
          ...pass,
          progress: {
            ...pass.progress,
            operationIds: withoutRepository(
              pass.progress.operationIds,
              repository.externalId,
            ),
          },
        },
        checkpointBlock('checkpoint-outcome-unknown', repository.externalId),
      );
    }
    log.warn('cloud worktree archive checkpoint poll failed', {
      worktreeId: job.worktreeId,
      operationId,
      error: errorMessage(error),
    });
    return WAIT;
  }
}

function receiptOf(
  job: ArchiveJob,
  operation: CoreGitOperation,
  facts: ReturnType<typeof pinned>,
): CloudWorktreeCheckpointReceiptV1 | null {
  const { result } = operation;
  if (
    result === null ||
    result.type !== 'CHECKPOINT' ||
    operation.sandboxId !== job.guard.coreSandboxId ||
    operation.repoId !== facts.repoId ||
    result.headSha !== facts.observed.headSha ||
    result.branch !== facts.observed.branch
  ) {
    return null;
  }
  return parseCloudWorktreeCheckpointReceipt({
    version: 1,
    outcome: 'CHECKPOINTED',
    operationId: operation.id,
    checkpointSha: result.checkpointSha,
    ref: result.ref,
    headSha: result.headSha,
    branch: result.branch,
    sourceSandboxId: operation.sandboxId,
    generation: facts.sample.generation,
    recordedAt: job.deps.now().toISOString(),
  });
}

async function settleCheckpoint(
  job: ArchiveJob,
  pass: ArchivePass,
  repository: ArchiveRepository,
  entry: CloudWorktreeArchiveCheckpointProgress,
  operation: CoreGitOperation,
): Promise<StepResult> {
  const settled: ArchivePass = {
    ...pass,
    progress: {
      ...pass.progress,
      operationIds: withoutRepository(
        pass.progress.operationIds,
        repository.externalId,
      ),
    },
  };
  switch (operation.status) {
    case 'QUEUED':
    case 'STARTING':
    case 'RUNNING':
      return WAIT;
    case 'CANCELLED':
      return blockArchive(
        job,
        settled,
        checkpointBlock('checkpoint-cancelled', repository.externalId),
      );
    case 'TIMED_OUT':
      return blockArchive(
        job,
        settled,
        checkpointBlock('checkpoint-timed-out', repository.externalId),
      );
    case 'FAILED':
      return checkpointFailed(job, settled, repository, entry, operation);
    case 'SUCCEEDED':
      break;
  }
  const facts = pinned(pass, repository);
  const receipt = receiptOf(job, operation, facts);
  if (receipt === null) {
    log.error('cloud worktree archive checkpoint receipt is invalid', {
      worktreeId: job.worktreeId,
      operationId: operation.id,
    });
    return blockArchive(
      job,
      settled,
      checkpointBlock('checkpoint-receipt-invalid', repository.externalId),
    );
  }
  if (!(await verifyFence(job, facts.safety))) {
    return blockArchive(job, settled, fenceLostBlock(false));
  }
  const progress: CloudWorktreeArchiveProgressV1 = {
    ...settled.progress,
    pendingIntent: undefined,
    nextAttemptAt: undefined,
    checkpoints: {
      ...settled.progress.checkpoints,
      [repository.externalId]: { ...entry, outcome: 'CHECKPOINTED' },
    },
  };
  if (
    !(await recordCheckpointReceipt(
      repository.id,
      receipt,
      job.guard,
      progress,
    ))
  ) {
    throw new WorktreeJobGuardError();
  }
  pass.progress = progress;
  log.info('cloud worktree archive checkpoint recorded', {
    worktreeId: job.worktreeId,
    attempt: job.guard.attempt,
    operationId: operation.id,
  });
  return CONTINUE;
}

function outstandingCheckpoint(
  job: ArchiveJob,
  pass: ArchivePass,
): {
  readonly repository: ArchiveRepository;
  readonly entry: CloudWorktreeArchiveCheckpointProgress;
  readonly operationId?: string;
} | null {
  const intent = pass.progress.pendingIntent;
  for (const repository of pass.repositories) {
    const entry = pass.progress.checkpoints?.[repository.externalId] ?? {
      sub: 1,
    };
    const operationId = pass.progress.operationIds?.[repository.externalId];
    if (operationId !== undefined) return { repository, entry, operationId };
    if (
      intent?.kind === 'checkpoint' &&
      intent.idempotencyKey === checkpointKey(job, repository, entry.sub)
    ) {
      return { repository, entry };
    }
  }
  return null;
}

async function settleOutstandingCheckpoint(
  job: ArchiveJob,
  pass: ArchivePass,
): Promise<StepResult> {
  const outstanding = outstandingCheckpoint(job, pass);
  if (outstanding === null) {
    await persist(job, pass, pass.step, {
      ...pass.progress,
      pendingIntent: undefined,
      operationIds: undefined,
    });
    return CONTINUE;
  }
  const { repository, entry, operationId } = outstanding;
  const answer =
    operationId === undefined
      ? await dispatchCheckpoint(job, pass, repository, entry)
      : await pollCheckpoint(job, pass, repository, operationId);
  if ('next' in answer) return answer;
  if (pass.progress.block === undefined) {
    return settleCheckpoint(job, pass, repository, entry, answer.operation);
  }
  switch (answer.operation.status) {
    case 'QUEUED':
    case 'STARTING':
    case 'RUNNING':
      return WAIT;
    case 'SUCCEEDED':
    case 'FAILED':
    case 'CANCELLED':
    case 'TIMED_OUT':
      break;
  }
  log.warn('cloud worktree archive settled a checkpoint under a block', {
    worktreeId: job.worktreeId,
    operationId: answer.operation.id,
    status: answer.operation.status,
  });
  await persist(job, pass, pass.step, {
    ...pass.progress,
    pendingIntent: undefined,
    nextAttemptAt: undefined,
    operationIds: withoutRepository(
      pass.progress.operationIds,
      repository.externalId,
    ),
  });
  return CONTINUE;
}

async function settleBeforeChoice(
  job: ArchiveJob,
  pass: ArchivePass,
): Promise<ArchivePass> {
  let current = pass;
  for (
    let passes = 0;
    passes < MAX_PASSES && checkpointUnsettled(current.progress);
    passes += 1
  ) {
    if (!(await keepLease(job))) throw new WorktreeJobGuardError();
    const result = await settleOutstandingCheckpoint(job, current);
    if (result.next === 'wait') {
      if (job.deps.now().getTime() + POLL_INTERVAL_MS > job.deadlineMs) break;
      await sleepFor(job.deps, POLL_INTERVAL_MS);
    } else if (result.next !== 'continue') {
      break;
    }
    const fresh = await readPass(job);
    if (fresh === null) throw new WorktreeJobGuardError();
    current = fresh;
  }
  if (checkpointUnsettled(current.progress)) {
    throw new CloudWorktreeError('cloud-worktree-archiving', {
      details: { reason: 'operation-settling' },
      retryAfterSeconds: 2,
    });
  }
  return current;
}

const CHECKPOINT_FAILURE_REASONS: Readonly<Record<string, string>> = {
  GIT_CHECKPOINT_PUSH_REJECTED: 'push-rejected',
  GIT_CREDENTIALS_UNAVAILABLE: 'credentials-unavailable',
  GIT_CHECKPOINT_UNSUPPORTED_STATE: 'unsupported-state',
  GIT_INDEX_UNMERGED: 'index-unmerged',
  GIT_HEAD_UNBORN: 'head-unborn',
};

function failureDetails(
  operation: CoreGitOperation,
): CloudWorktreeErrorDetails {
  const details = operation.error?.details ?? {};
  return (
    readCloudWorktreeErrorDetails({
      remoteSha: details.remote_sha,
      actualHead: details.actual_head,
      actualBranch: details.actual_branch,
    }) ?? {}
  );
}

async function checkpointFailed(
  job: ArchiveJob,
  pass: ArchivePass,
  repository: ArchiveRepository,
  entry: CloudWorktreeArchiveCheckpointProgress,
  operation: CoreGitOperation,
): Promise<StepResult> {
  const code = operation.error?.code ?? null;
  log.warn('cloud worktree archive checkpoint failed', {
    worktreeId: job.worktreeId,
    operationId: operation.id,
    code,
  });
  if (code === 'GIT_OPERATION_OUTCOME_UNKNOWN') {
    if (entry.unknownRetried === true) {
      return blockArchive(
        job,
        pass,
        checkpointBlock('checkpoint-outcome-unknown', repository.externalId),
      );
    }
    await persist(job, pass, 'FENCED', {
      ...pass.progress,
      pendingIntent: undefined,
      sample: undefined,
      checkpoints: {
        ...pass.progress.checkpoints,
        [repository.externalId]: {
          ...entry,
          sub: entry.sub + 1,
          unknownRetried: true,
        },
      },
    });
    return CONTINUE;
  }
  if (code === 'GIT_HEAD_MISMATCH' || code === 'GIT_BRANCH_MISMATCH') {
    return renewFenceAndResample(job, pass, {
      externalId: repository.externalId,
      entry,
      details: failureDetails(operation),
    });
  }
  if (code !== null && BUSY_CODES.has(code)) {
    await persist(job, pass, 'CHECKPOINTING', {
      ...pass.progress,
      pendingIntent: undefined,
      checkpoints: {
        ...pass.progress.checkpoints,
        [repository.externalId]: { ...entry, sub: entry.sub + 1 },
      },
    });
    return waitUntilLater(job, pass, BUSY_BACKOFF_MS);
  }
  if (code === NETWORK_GATE_CODE) {
    return blockArchive(
      job,
      pass,
      archiveBlock(
        'cloud-worktree-checkpoint-disabled',
        BEFORE_TEARDOWN_CHOICES,
        {
          repositoryId: repository.externalId,
        },
      ),
    );
  }
  if (code === 'GIT_CHECKPOINT_LFS_UNSUPPORTED') {
    return blockArchive(
      job,
      pass,
      archiveBlock(
        'cloud-worktree-checkpoint-lfs-unsupported',
        BEFORE_TEARDOWN_CHOICES,
        { repositoryId: repository.externalId },
      ),
    );
  }
  return blockArchive(
    job,
    pass,
    checkpointBlock(
      (code === null ? undefined : CHECKPOINT_FAILURE_REASONS[code]) ??
        'checkpoint-failed',
      repository.externalId,
      failureDetails(operation),
    ),
  );
}

type TeardownOutcome = NonNullable<CloudWorktreeArchiveProgressV1['teardown']>;

async function finishTeardown(
  job: ArchiveJob,
  pass: ArchivePass,
  teardown: TeardownOutcome,
): Promise<StepResult> {
  if (teardown.outcome === 'WARNING') {
    log.warn('cloud worktree archive teardown warning', {
      worktreeId: job.worktreeId,
      reason: teardown.reason ?? null,
      exitCode: teardown.exitCode,
    });
  }
  await persist(job, pass, 'STOPPING', {
    ...pass.progress,
    pendingIntent: undefined,
    nextAttemptAt: undefined,
    teardown,
  });
  return CONTINUE;
}

async function ensureFence(
  job: ArchiveJob,
  pass: ArchivePass,
): Promise<boolean | StepResult> {
  if (pass.progress.discarded === true) return true;
  const { safety } = pass.progress;
  if (safety !== undefined && pass.progress.pendingIntent?.kind !== 'safety') {
    return verifyFence(job, safety);
  }
  const result = await acquireSafety(job, pass);
  if (result.kind === 'pending') {
    return waitUntilLater(job, pass, result.retryAfterMs);
  }
  if (result.kind === 'blocked') return false;
  if (result.sandboxId !== job.guard.coreSandboxId) {
    await releaseFence(job, result);
    return false;
  }
  await persist(job, pass, pass.step, {
    ...pass.progress,
    pendingIntent: undefined,
    safety: {
      fenceId: result.fenceId,
      providerSessionId: result.providerSessionId,
      sandboxId: result.sandboxId,
      lfs: result.lfs,
    },
  });
  return true;
}

async function teardownStep(
  job: ArchiveJob,
  pass: ArchivePass,
): Promise<StepResult> {
  const { progress } = pass;
  if (progress.teardown !== undefined) {
    await persist(job, pass, 'STOPPING', progress);
    return CONTINUE;
  }
  if (progress.teardownCommandId !== undefined) {
    return pollTeardown(job, pass, progress.teardownCommandId);
  }
  if (progress.pendingIntent?.kind !== 'teardown') {
    const fence = await ensureFence(job, pass);
    if (fence === false) return blockArchive(job, pass, fenceLostBlock(false));
    if (fence !== true) return fence;
    switch (await readSandboxLife(job)) {
      case 'running':
        break;
      case 'lost':
        return finishTeardown(job, pass, {
          outcome: 'SKIPPED',
          reason: 'sandbox-lost',
          exitCode: null,
        });
      case 'asleep':
        return finishTeardown(job, pass, {
          outcome: 'SKIPPED',
          reason: 'sandbox-asleep',
          exitCode: null,
        });
      case 'failed':
        return waitUntilLater(job, pass, FAILED_SANDBOX_BACKOFF_MS);
      case 'stopping':
      case 'starting':
      case 'unknown':
        return WAIT;
    }
  }
  return dispatchTeardown(job, pass);
}

async function dispatchTeardown(
  job: ArchiveJob,
  pass: ArchivePass,
): Promise<StepResult> {
  await recordIntent(job, pass, 'teardown', intentKey(job, 'teardown'));
  await assertWorktreeJobGuardHeld(job.guard);
  let answer: Awaited<
    ReturnType<CloudWorktreeArchiveCorePort['teardownSandbox']>
  >;
  try {
    answer = await job.deps.core.teardownSandbox(
      job.coreAccountId,
      sandboxOf(job),
      intentKey(job, 'teardown'),
      { archiveFenceId: ownerFenceId(job, pass) },
    );
  } catch (error) {
    if (error instanceof WorktreeJobGuardError) throw error;
    const code = error instanceof CoreApiError ? (error.code ?? null) : null;
    const status = error instanceof CoreApiError ? error.status : 0;
    log.warn('cloud worktree archive teardown not acknowledged', {
      worktreeId: job.worktreeId,
      status,
      code,
      error: errorMessage(error),
    });
    if (status === 404 && code !== CORE_CONTRACT_VIOLATION) {
      return finishTeardown(job, pass, {
        outcome: 'SKIPPED',
        reason: 'sandbox-lost',
        exitCode: null,
      });
    }
    if (status === 409 && code !== null && ASLEEP_CODES.has(code)) {
      return finishTeardown(job, pass, {
        outcome: 'SKIPPED',
        reason: 'sandbox-asleep',
        exitCode: null,
      });
    }
    if (status === 409 && code !== null && BUSY_CODES.has(code)) {
      return waitUntilLater(job, pass, busyRetryAfterMs(error));
    }
    if (
      !(error instanceof CoreApiError) ||
      code === CORE_CONTRACT_VIOLATION ||
      status === 0 ||
      status === 408 ||
      status === 429 ||
      status >= 500
    ) {
      return waitUntilLater(job, pass, REPLAY_BACKOFF_MS);
    }
    return finishTeardown(job, pass, {
      outcome: 'WARNING',
      reason: 'teardown-refused',
      exitCode: null,
    });
  }
  if (answer.status === 'SKIPPED') {
    return finishTeardown(job, pass, {
      outcome: 'SKIPPED',
      reason: 'no-teardown',
      exitCode: null,
    });
  }
  await persist(job, pass, 'TEARDOWN', {
    ...pass.progress,
    pendingIntent: undefined,
    nextAttemptAt: undefined,
    teardownCommandId: answer.command.id,
  });
  return CONTINUE;
}

async function pollTeardown(
  job: ArchiveJob,
  pass: ArchivePass,
  commandId: string,
): Promise<StepResult> {
  let command: Awaited<
    ReturnType<CloudWorktreeArchiveCorePort['getSandboxCommand']>
  >;
  try {
    command = await job.deps.core.getSandboxCommand(
      job.coreAccountId,
      sandboxOf(job),
      commandId,
    );
  } catch (error) {
    if (error instanceof WorktreeJobGuardError) throw error;
    log.warn('cloud worktree archive teardown poll failed', {
      worktreeId: job.worktreeId,
      commandId,
      error: errorMessage(error),
    });
    return WAIT;
  }
  switch (command.status) {
    case 'QUEUED':
    case 'STARTING':
    case 'RUNNING':
      return WAIT;
    case 'SUCCEEDED':
      return finishTeardown(
        job,
        pass,
        command.exitCode === null || command.exitCode === 0
          ? { outcome: 'SUCCEEDED', exitCode: command.exitCode }
          : {
              outcome: 'WARNING',
              reason: 'teardown-failed',
              exitCode: command.exitCode,
            },
      );
    case 'FAILED':
    case 'CANCELLED':
    case 'TIMED_OUT':
      return finishTeardown(job, pass, {
        outcome: 'WARNING',
        reason: teardownFailureReason(command.status, command.exitCode),
        exitCode: command.exitCode,
      });
  }
}

function teardownFailureReason(
  status: 'FAILED' | 'CANCELLED' | 'TIMED_OUT',
  exitCode: number | null,
): string {
  if (exitCode === null) return 'teardown-termination-unconfirmed';
  switch (status) {
    case 'FAILED':
      return 'teardown-failed';
    case 'CANCELLED':
      return 'teardown-cancelled';
    case 'TIMED_OUT':
      return 'teardown-timed-out';
  }
}

async function stoppingStep(
  job: ArchiveJob,
  pass: ArchivePass,
): Promise<StepResult> {
  switch (await readSandboxLife(job)) {
    case 'asleep':
    case 'lost':
      return finishArchive(job, pass);
    case 'stopping':
    case 'unknown':
      return WAIT;
    case 'failed':
      return waitUntilLater(job, pass, FAILED_SANDBOX_BACKOFF_MS);
    case 'running':
    case 'starting':
      return dispatchStop(job, pass);
  }
}

async function dispatchStop(
  job: ArchiveJob,
  pass: ArchivePass,
): Promise<StepResult> {
  const fence = await ensureFence(job, pass);
  if (fence === false) {
    return blockArchive(job, pass, fenceLostBlock(true), 'STOPPING');
  }
  if (fence !== true) return fence;
  await recordIntent(job, pass, 'stop', intentKey(job, 'stop'));
  await assertWorktreeJobGuardHeld(job.guard);
  try {
    await job.deps.core.stopSandbox(job.coreAccountId, sandboxOf(job));
  } catch (error) {
    if (error instanceof WorktreeJobGuardError) throw error;
    log.warn('cloud worktree archive stop not acknowledged', {
      worktreeId: job.worktreeId,
      status: error instanceof CoreApiError ? error.status : null,
      code: error instanceof CoreApiError ? (error.code ?? null) : null,
      error: errorMessage(error),
    });
  }
  return WAIT;
}

async function finishArchive(
  job: ArchiveJob,
  pass: ArchivePass,
): Promise<StepResult> {
  const { safety } = pass.progress;
  if (
    !(await (safety === undefined
      ? releaseUnansweredFence(job, pass)
      : releaseFence(job, safety)))
  ) {
    return waitUntilLater(job, pass, REPLAY_BACKOFF_MS);
  }
  const archived = await prisma.$transaction(async (tx) => {
    await lockCloudWorkspace(tx, job.workspaceId);
    await lockCloudWorktree(tx, job.worktreeId, job.workspaceId);
    return completeWorktreeArchiveLocked(tx, job.guard, job.deps.now());
  });
  if (!archived) throw new WorktreeJobGuardError();
  log.info('cloud worktree archived', {
    worktreeId: job.worktreeId,
    attempt: job.guard.attempt,
    teardown: pass.progress.teardown?.outcome ?? null,
    discarded: pass.progress.discarded === true,
  });
  return { next: 'archived' };
}

async function cancelArchive(
  job: ArchiveJob,
  pass: ArchivePass,
): Promise<StepResult> {
  if (!isCancellableStep(pass.step)) throw cloudWorktreeChanged();
  if (pass.progress.cancelRequested !== true) {
    await persist(job, pass, pass.step, {
      ...pass.progress,
      cancelRequested: true,
    });
  }
  if (checkpointUnsettled(pass.progress)) {
    return settleOutstandingCheckpoint(job, pass);
  }
  const { safety } = pass.progress;
  if (
    !(await (safety === undefined
      ? releaseUnansweredFence(job, pass)
      : releaseFence(job, safety)))
  ) {
    return waitUntilLater(job, pass, REPLAY_BACKOFF_MS);
  }
  await persist(job, pass, pass.step, {
    version: 1,
    attempt: job.guard.attempt,
    ...(pass.progress.origin === undefined
      ? {}
      : { origin: pass.progress.origin }),
    cancelRequested: true,
  });
  const cancelled = await prisma.$transaction(async (tx) => {
    await lockCloudWorkspace(tx, job.workspaceId);
    await lockCloudWorktree(tx, job.worktreeId, job.workspaceId);
    return cancelWorktreeArchiveLocked(tx, job.guard);
  });
  if (!cancelled) throw new WorktreeJobGuardError();
  log.info('cloud worktree archive cancelled', {
    worktreeId: job.worktreeId,
    attempt: job.guard.attempt,
  });
  return { next: 'cancelled' };
}

function assertOffered(
  pass: ArchivePass,
  choice: CloudWorktreeArchiveChoice,
): CloudWorktreeArchiveBlockDto {
  const { block } = pass.progress;
  if (block === undefined || !block.choices.includes(choice)) {
    throw cloudWorktreeChanged();
  }
  return block;
}

async function applyChoice(
  job: ArchiveJob,
  pass: ArchivePass,
  choice: CloudWorktreeArchiveChoice,
  retryWakeConsent = false,
): Promise<StepResult> {
  if (choice !== 'cancel' && checkpointUnsettled(pass.progress)) {
    return applyChoice(
      job,
      await settleBeforeChoice(job, pass),
      choice,
      retryWakeConsent,
    );
  }
  switch (choice) {
    case 'cancel': {
      if (pass.progress.block !== undefined) assertOffered(pass, 'cancel');
      if (!isCancellableStep(pass.step)) throw cloudWorktreeChanged();
      return cancelArchive(job, pass);
    }
    case 'wake': {
      assertOffered(pass, 'wake');
      await persist(job, pass, 'FENCED', {
        ...pass.progress,
        block: undefined,
        sample: undefined,
        nextAttemptAt: undefined,
        wakeConsent: true,
      });
      return CONTINUE;
    }
    case 'retry': {
      assertOffered(pass, 'retry');
      const { safety } = pass.progress;
      const keepFence =
        pass.step !== 'CHECKPOINT_BLOCKED' &&
        ownerFenceId(job, pass) !== undefined;
      if (
        safety !== undefined &&
        !keepFence &&
        !(await releaseFence(job, safety))
      ) {
        return waitUntilLater(job, pass, REPLAY_BACKOFF_MS);
      }
      if (pass.step === 'CHECKPOINT_BLOCKED') {
        await persist(job, pass, pass.step, {
          ...pass.progress,
          safety: undefined,
        });
        const next = await prisma.$transaction(async (tx) => {
          await lockCloudWorktree(tx, job.worktreeId, null);
          return restartWorktreeArchiveAttemptLocked(tx, job.guard, {
            wakeConsent: retryWakeConsent,
          });
        });
        if (next === null) throw new WorktreeJobGuardError();
        job.guard = next;
        return CONTINUE;
      }
      if (keepFence) {
        await recordIntent(job, pass, 'safety', intentKey(job, 'safety'));
      }
      await persist(job, pass, pass.step, {
        ...pass.progress,
        block: undefined,
        safety: keepFence ? safety : undefined,
      });
      return CONTINUE;
    }
    case 'discard': {
      const block = assertOffered(pass, 'discard');
      const skipped = pass.repositories.filter(
        (repository) =>
          pass.progress.checkpoints?.[repository.externalId]?.outcome !==
          'CHECKPOINTED',
      );
      const step: CloudWorktreeArchiveStep =
        pass.step === 'CHECKPOINT_BLOCKED' ? 'TEARDOWN' : pass.step;
      const progress: CloudWorktreeArchiveProgressV1 = {
        ...pass.progress,
        block: undefined,
        nextAttemptAt: undefined,
        discarded: true,
        checkpoints: {
          ...pass.progress.checkpoints,
          ...Object.fromEntries(
            skipped.map((repository) => [
              repository.externalId,
              {
                sub:
                  pass.progress.checkpoints?.[repository.externalId]?.sub ?? 1,
                outcome: 'SKIPPED_BY_USER' as const,
              },
            ]),
          ),
        },
      };
      if (
        !(await recordWorktreeArchiveDiscard(job.guard, {
          step,
          progress,
          skipped: skipped.map((repository) => ({
            worktreeRepositoryId: repository.id,
            code: block.code,
          })),
          recordedAt: job.deps.now(),
        }))
      ) {
        throw new WorktreeJobGuardError();
      }
      pass.step = step;
      pass.progress = progress;
      log.info('cloud worktree archive discarded unsaved changes', {
        worktreeId: job.worktreeId,
        attempt: job.guard.attempt,
        repositories: skipped.length,
        code: block.code,
      });
      return CONTINUE;
    }
  }
}

async function readJobContext(worktreeId: number): Promise<{
  readonly externalId: string;
  readonly workspaceId: number;
  readonly coreAccountId: string;
  readonly userId: number;
} | null> {
  const row = await prisma.cloudWorktree.findUnique({
    where: { id: worktreeId },
    select: {
      externalId: true,
      cloudWorkspaceId: true,
      cloudWorkspace: { select: { accountId: true } },
    },
  });
  if (row === null) return null;
  const account = await prisma.cloudAccount.findUnique({
    where: { id: row.cloudWorkspace.accountId },
    select: { coreContextAccountId: true, userId: true },
  });
  if (account === null || account.coreContextAccountId === '') {
    throw new Error('Cloud worktree account has no Core tenancy.');
  }
  return {
    externalId: row.externalId,
    workspaceId: row.cloudWorkspaceId,
    coreAccountId: account.coreContextAccountId,
    userId: account.userId,
  };
}

async function jobFor(
  deps: CloudWorktreeArchiveDependencies,
  worktreeId: number,
  guard: WorktreeJobGuard,
  deadlineMs: number,
): Promise<ArchiveJob | null> {
  const context = await readJobContext(worktreeId);
  if (context === null) return null;
  return {
    deps,
    safety: resolveArchiveSafety(deps.archiveSafety),
    worktreeId,
    worktreeExternalId: context.externalId,
    workspaceId: context.workspaceId,
    coreAccountId: context.coreAccountId,
    userId: context.userId,
    deadlineMs,
    guard,
    renewedAt: deps.now().getTime(),
  };
}

async function releaseLease(worktreeId: number, token: string): Promise<void> {
  try {
    await releaseWorktreeJobLease(worktreeId, token);
  } catch (error) {
    log.warn('cloud worktree archive lease release deferred', {
      worktreeId,
      error: errorMessage(error),
    });
  }
}

export async function advanceCloudWorktreeArchiveJob(
  deps: CloudWorktreeArchiveDependencies,
  worktreeId: number,
  options: { readonly deadlineMs: number; readonly guard: WorktreeJobGuard },
): Promise<CloudWorktreeArchiveOutcome> {
  if (options.guard.worktreeId !== worktreeId) {
    throw new Error('A worktree job guard was minted for another worktree.');
  }
  const job = await jobFor(deps, worktreeId, options.guard, options.deadlineMs);
  if (job === null) return { kind: 'superseded' };
  return runArchive(job, { respectBackoff: false });
}

export async function resumeCloudWorktreeArchiveJob(
  deps: CloudWorktreeArchiveDependencies,
  worktreeId: number,
  options: {
    readonly deadlineMs: number;
    readonly expected?: CloudWorktreeArchiveContinuation;
  },
): Promise<CloudWorktreeArchiveOutcome> {
  const row = await prisma.cloudWorktree.findUnique({
    where: { id: worktreeId },
    select: { state: true, archivedAt: true, purgedAt: true },
  });
  if (row === null || row.purgedAt !== null) return { kind: 'superseded' };
  if (
    options.expected === undefined &&
    row.state === 'ARCHIVED' &&
    row.archivedAt !== null
  ) {
    return { kind: 'archived' };
  }
  if (options.expected === undefined && row.state !== 'ARCHIVING')
    return { kind: 'superseded' };
  const lease = await acquireWorktreeJobLease(
    worktreeId,
    deps.now(),
    WORKTREE_JOB_LEASE_MS,
    options.expected,
  );
  if (!('token' in lease)) return { kind: 'pending' };
  try {
    const job = await jobFor(deps, worktreeId, lease.guard, options.deadlineMs);
    if (job === null) return { kind: 'superseded' };
    return await runArchive(job, { respectBackoff: true });
  } finally {
    await releaseLease(worktreeId, lease.token);
  }
}

export interface CloudWorktreeArchiveContinuation {
  readonly userId: number;
  readonly worktreeExternalId: string;
  readonly expectedArchiveAttempt: number;
  readonly expectedRevision: number;
  readonly expectedAggregateRevision?: number;
}

export async function continueCloudWorktreeArchiveJob(
  deps: CloudWorktreeArchiveDependencies,
  input: CloudWorktreeArchiveContinuation,
): Promise<CloudWorktreeArchiveOutcome> {
  if (
    !Number.isSafeInteger(input.expectedRevision) ||
    input.expectedRevision < 0 ||
    !Number.isSafeInteger(input.expectedArchiveAttempt) ||
    input.expectedArchiveAttempt < 1
  ) {
    throw new CloudWorktreeError('cloud-worktree-request-invalid');
  }
  const row = await readOwnedWorktreeRow(
    input.userId,
    input.worktreeExternalId,
  );
  if (row === null) throw new CloudNotFoundError('worktree not found');
  return resumeCloudWorktreeArchiveJob(deps, row.id, {
    deadlineMs: deps.now().getTime() + CLOUD_WORKTREE_ARCHIVE_BUDGET_MS,
    expected: input,
  });
}

export interface CloudWorktreeArchiveStart {
  readonly userId: number;
  readonly worktreeExternalId: string;
  readonly expectedRevision: number;
  readonly wake?: boolean;
  readonly system?: boolean;
  readonly expectedAggregateRevision?: number;
}

async function consentsToArchiveWake(
  deps: CloudWorktreeArchiveDependencies,
  input: Pick<CloudWorktreeArchiveStart, 'userId' | 'wake' | 'system'>,
  row: Pick<OwnedWorktreeRow, 'cloudWorkspace'>,
): Promise<boolean> {
  if (input.system === true) return false;
  const gate = deps.assertArchiveWakeFundable;
  if (gate === undefined) {
    if (input.wake === true) {
      throw new Error('An archive wake needs the spend gate.');
    }
    return false;
  }
  try {
    await gate(input.userId, row.cloudWorkspace.ownerOrganization);
    return true;
  } catch (error) {
    if (input.wake === true) throw error;
    log.info('cloud worktree archive records no wake consent', {
      reason: error instanceof Error ? error.name : 'unknown',
    });
    return false;
  }
}

function pausedForWake(row: { readonly archiveProgress: unknown }): boolean {
  return (
    parseCloudWorktreeArchiveProgress(row.archiveProgress)?.block?.code ===
    'cloud-worktree-wake-required'
  );
}

async function resumeAskedArchive(
  deps: CloudWorktreeArchiveDependencies,
  input: CloudWorktreeArchiveStart,
  row: OwnedWorktreeRow,
  deadlineMs: number,
): Promise<CloudWorktreeArchiveOutcome> {
  if (pausedForWake(row) && (await consentsToArchiveWake(deps, input, row))) {
    try {
      return await chooseCloudWorktreeArchiveJob(deps, {
        userId: input.userId,
        worktreeExternalId: input.worktreeExternalId,
        expectedArchiveAttempt: row.archiveAttempt,
        choice: 'wake',
      });
    } catch (error) {
      if (
        !(error instanceof CloudWorktreeError) ||
        (error.code !== 'cloud-worktree-changed' &&
          error.code !== 'cloud-worktree-archiving')
      ) {
        throw error;
      }
    }
  }
  return resumeCloudWorktreeArchiveJob(deps, row.id, { deadlineMs });
}

export async function startCloudWorktreeArchiveJob(
  deps: CloudWorktreeArchiveDependencies,
  input: CloudWorktreeArchiveStart,
): Promise<CloudWorktreeArchiveOutcome> {
  if (
    !Number.isSafeInteger(input.expectedRevision) ||
    input.expectedRevision < 0 ||
    (input.wake !== undefined && typeof input.wake !== 'boolean')
  ) {
    throw new CloudWorktreeError('cloud-worktree-request-invalid');
  }
  const row = await readOwnedWorktreeRow(
    input.userId,
    input.worktreeExternalId,
  );
  if (row === null) throw new CloudNotFoundError('worktree not found');
  const deadlineMs = deps.now().getTime() + CLOUD_WORKTREE_ARCHIVE_BUDGET_MS;
  if (row.state === 'ARCHIVING') {
    return resumeAskedArchive(deps, input, row, deadlineMs);
  }
  if (row.archivedAt !== null) {
    if (row.state === 'ARCHIVED') return { kind: 'archived' };
    throw new CloudWorktreeError('cloud-worktree-archived');
  }
  const wakeConsent = await consentsToArchiveWake(deps, input, row);
  const lease = await prisma.$transaction(async (tx) => {
    await lockCloudWorkspace(tx, row.cloudWorkspaceId);
    await lockCloudWorktree(tx, row.id, row.cloudWorkspaceId);
    const current = await tx.cloudWorktree.findUnique({
      where: { id: row.id },
      include: {
        cloudWorkspace: {
          select: { purgedAt: true, account: { select: { userId: true } } },
        },
      },
    });
    if (
      current === null ||
      current.purgedAt !== null ||
      current.cloudWorkspace.purgedAt !== null ||
      current.cloudWorkspace.account.userId !== input.userId
    ) {
      throw new CloudNotFoundError('worktree not found');
    }
    await assertWorktreeNotCombiningLocked(tx, current.activeCombineId);
    if (current.state === 'ARCHIVING') return null;
    if (
      current.lifecycleRevision !== input.expectedRevision ||
      (input.expectedAggregateRevision !== undefined &&
        current.revision !== input.expectedAggregateRevision)
    ) {
      throw cloudWorktreeChanged();
    }
    if (current.archivedAt !== null) {
      throw new CloudWorktreeError('cloud-worktree-archived');
    }
    if (current.recoveryProgress !== null) {
      throw new CloudWorktreeError('cloud-worktree-recovery-in-progress');
    }
    if (current.state !== 'READY') {
      throw new CloudWorktreeError('cloud-worktree-archive-first', {
        details: {
          reason:
            current.state === 'ARCHIVED'
              ? 'already-archived'
              : 'setup-not-finished',
        },
      });
    }
    const established = await establishWorktreeJobLocked(tx, row.id, {
      from: ['READY'],
      to: 'ARCHIVING',
      now: deps.now(),
      ttlMs: WORKTREE_JOB_LEASE_MS,
      archive: { wakeConsent },
    });
    if (established === null) {
      throw new CloudWorktreeError('cloud-worktree-provisioning-in-progress');
    }
    return established;
  });
  if (lease === null) {
    return resumeCloudWorktreeArchiveJob(deps, row.id, { deadlineMs });
  }
  log.info('cloud worktree archive fenced', {
    worktreeId: row.id,
    attempt: lease.guard.attempt,
    wakeConsent,
  });
  try {
    const job = await jobFor(deps, row.id, lease.guard, deadlineMs);
    if (job === null) return { kind: 'superseded' };
    return await runArchive(job, { respectBackoff: false });
  } finally {
    await releaseLease(row.id, lease.token);
  }
}

export interface CloudWorktreeArchiveChoiceRequest {
  readonly userId: number;
  readonly worktreeExternalId: string;
  readonly expectedArchiveAttempt: number;
  readonly choice: CloudWorktreeArchiveChoice;
}

export async function chooseCloudWorktreeArchiveJob(
  deps: CloudWorktreeArchiveDependencies,
  input: CloudWorktreeArchiveChoiceRequest,
): Promise<CloudWorktreeArchiveOutcome> {
  if (
    !ARCHIVE_CHOICES.includes(input.choice) ||
    !Number.isSafeInteger(input.expectedArchiveAttempt) ||
    input.expectedArchiveAttempt < 1
  ) {
    throw new CloudWorktreeError('cloud-worktree-request-invalid');
  }
  const row = await readOwnedWorktreeRow(
    input.userId,
    input.worktreeExternalId,
  );
  if (row === null) throw new CloudNotFoundError('worktree not found');
  if (
    row.state !== 'ARCHIVING' ||
    row.archiveAttempt !== input.expectedArchiveAttempt
  ) {
    throw cloudWorktreeChanged();
  }
  const retryWakeConsent =
    input.choice === 'retry' &&
    (await consentsToArchiveWake(deps, { userId: input.userId }, row));
  const now = deps.now();
  const lease = await acquireWorktreeJobLease(
    row.id,
    now,
    WORKTREE_JOB_LEASE_MS,
  );
  if (!('token' in lease)) {
    throw new CloudWorktreeError('cloud-worktree-archiving', {
      details: { reason: 'archive-busy' },
      retryAfterSeconds: Math.max(
        1,
        Math.ceil((lease.busyUntil.getTime() - now.getTime()) / 1_000),
      ),
    });
  }
  try {
    const job = await jobFor(
      deps,
      row.id,
      lease.guard,
      now.getTime() + CLOUD_WORKTREE_ARCHIVE_BUDGET_MS,
    );
    if (job === null) throw new CloudNotFoundError('worktree not found');
    const pass = await readPass(job);
    if (pass === null || job.guard.attempt !== input.expectedArchiveAttempt) {
      throw cloudWorktreeChanged();
    }
    log.info('cloud worktree archive choice', {
      worktreeId: row.id,
      attempt: job.guard.attempt,
      choice: input.choice,
    });
    let applied: StepResult;
    try {
      applied = await applyChoice(job, pass, input.choice, retryWakeConsent);
    } catch (error) {
      if (error instanceof WorktreeJobGuardError) return { kind: 'superseded' };
      throw error;
    }
    switch (applied.next) {
      case 'continue':
      case 'wait':
        return await runArchive(job, { respectBackoff: false });
      case 'pending':
        return { kind: 'pending' };
      case 'blocked':
        return { kind: 'blocked' };
      case 'archived':
        return { kind: 'archived' };
      case 'cancelled':
        return { kind: 'cancelled' };
      case 'superseded':
        return { kind: 'superseded' };
    }
  } finally {
    await releaseLease(row.id, lease.token);
  }
}
