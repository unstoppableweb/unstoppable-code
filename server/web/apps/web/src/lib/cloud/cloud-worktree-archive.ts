// ---------------------------------------------------------------------------
// The archive job of a repository worktree (REG-3022 C2). Server-only.
//
// Archiving saves a worktree's changes as a checkpoint, runs its teardown
// and stops its sandbox, in that order (Core requires it), and then retains
// the worktree. It is a durable job under the worktree's one job lease
// (D10): every step's intent and Core idempotency key is persisted before
// the call, a lost answer is replayed with the same key, and every
// acknowledgement re-checks the lease token, attempt, revisions and sandbox
// so a worker whose lease expired cannot publish, tear down or stop.
//
// FENCED (`establishWorktreeJobLocked`, under the project and worktree
//   locks): the worktree is ARCHIVING, so no turn, chat, fork, file write,
//   terminal or rename is admitted any more, and the lifecycle revision moved.
//   The job waits for the operations already admitted (reaping a claim its
//   handler abandoned past `WORKTREE_EXECUTION_CLAIM_ABANDONED_MS`) and
//   interrupts every running turn of every session of the worktree: open
//   tabs, closed tabs and their superseded sessions alike. A settled claim
//   is not proof that a stream or a PTY closed; only the fence below is.
// Wake and safety: `git/status` with `wake=false` on the worktree's own git
//   session (D6: no chat is needed). Asking to archive is consent to wake a
//   sleeping sandbox long enough to save it (CAN-6981), recorded when the
//   job is admitted if the user could fund the wake (R73, R75); with it the
//   wake goes through the status read. Without it (an unfunded user, a
//   former member's archive) a sleeping sandbox blocks with
//   `cloud-worktree-wake-required`, R56. A lost one blocks with its loss and
//   is never woken (R89). With no session recorded, one is started without
//   consent only on a sandbox that reads running, re-read right before the
//   start (an immediate attach could wake it).
//   Then the C0 fence for the sampled generation, obtained only through
//   `resolveArchiveSafety`: absent or refused, the archive blocks
//   (`cloud-worktree-archive-isolation-unavailable` or the LFS refusal) and
//   nothing is saved, torn down or stopped. Diff statistics never stand in.
//   Core's fence drains by stopping the sandbox (`pending` until it holds);
//   held, the checkout is sampled again under it, the read waking the
//   sandbox as the fence's owner (`archiveFenceId`), and the fence pins that
//   generation. Every later git and teardown call carries the fence id.
// CHECKPOINTING: per repository, `checkpoint:<id>:<attempt>:<repo>:d<sub>`
//   pinned to the sampled HEAD, branch and generation. A success counts only
//   with a valid receipt and a fence still held; receipt, `lastCheckpointAt`
//   and this attempt's `lastArchiveOutcome` are written together. CANCELLED
//   and TIMED_OUT block distinctly; an unknown outcome earns one new key
//   after a re-sample; drift renews the fence and re-samples (bounded); Core
//   barriers wait with a durable next-attempt time.
// CHECKPOINT_BLOCKED: waits for an explicit choice the block offers (retry,
//   discard, cancel, wake). Retry is a new attempt (new keys); discard
//   records SKIPPED_BY_USER and keeps the last successful receipt; cancel
//   returns to READY once nothing is outstanding and the fence is released.
//   A checkpoint Core may still be running is never forgotten (R58): its key
//   is replayed and its operation settled before any choice acts.
// TEARDOWN: once, by key, after the checkpoint (or the explicit discard). A
//   confirmed nonzero exit is a warning; an end with no confirmed exit is
//   `teardown-termination-unconfirmed` (R55), kept on the archive outcome,
//   and the stop still follows; an ambiguous dispatch stays pending and
//   replays its key.
// STOPPING → ARCHIVED: the guard and the fence are confirmed right before the
//   stop, and the stop is confirmed by the sandbox's state (stopped, deleted,
//   or a confirmed loss), never by the answer to the request. The terminal
//   write (`completeWorktreeArchiveLocked`) stamps `archivedAt`.
//
// No database lock is held across Core or provider I/O.
// ---------------------------------------------------------------------------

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

/** How long one user request advances the archive before it answers pending. */
export const CLOUD_WORKTREE_ARCHIVE_BUDGET_MS = 20_000;
const POLL_INTERVAL_MS = 1_000;
/** A keyed request whose answer was lost is replayed no sooner than this. */
const REPLAY_BACKOFF_MS = 5_000;
/** Core's busy answers name at most five seconds (`retryAfterMs`). */
const BUSY_BACKOFF_MS = 5_000;
/** A sandbox in a FAILED state that is not a confirmed loss is re-read later. */
const FAILED_SANDBOX_BACKOFF_MS = 30_000;
/** Fence renewals and re-samples one attempt may take after drift. */
const MAX_RESAMPLES = 2;
/** Core waits at most this long for a git operation before it answers. */
const MAX_GIT_WAIT_MS = 25_000;
/** A pass that keeps making progress still ends; the next request goes on. */
const MAX_PASSES = 200;

/** `git/status` entries that mean "not yet", not "broken". */
const NOT_READY_GIT_CODES: ReadonlySet<string> = new Set([
  'GIT_REPOSITORY_NOT_READY',
  'SANDBOX_NOT_READY',
]);
/** Core's busy barriers: the operation waits, it is not refused. */
const BUSY_CODES: ReadonlySet<string> = new Set([
  'SANDBOX_LEASE_CONFLICT',
  'SANDBOX_COMMAND_TERMINATION_PENDING',
  'SANDBOX_GITHUB_AUTH_CONFLICT',
  // The archive's own fence, still draining.
  'ARCHIVE_FENCE_DRAINING',
]);
/** The sandbox went to sleep (or is going) under a request. */
const ASLEEP_CODES: ReadonlySet<string> = new Set([
  'SANDBOX_NOT_READY',
  'SANDBOX_STOPPING',
]);
const NETWORK_GATE_CODE = 'SANDBOX_GIT_NETWORK_OPERATIONS_DISABLED';
const COMMIT_SHA = /^[0-9a-f]{40}$/;

/** Session statuses with work running in them (`isLiveChatSession`). */
const RUNNING_SESSION_STATUSES: ReadonlySet<string> = new Set([
  'STARTING',
  'RUNNING',
  'CANCELLING',
]);
/**
 * Queued statuses: running soon, unless an unstarted continuation, or (R86)
 * a session that never took a message (`neverTookAMessage`).
 */
const QUEUED_SESSION_STATUSES: ReadonlySet<string> = new Set([
  'QUEUED',
  'CONTINUE_REQUESTED',
]);

// ---------------------------------------------------------------------------
// Contract
// ---------------------------------------------------------------------------

/** The Core calls the archive job makes; every one exists on the facade. */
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
  /**
   * The C0 fence. Absent means blocked, never allowed: the job reads it only
   * through `resolveArchiveSafety`.
   */
  readonly archiveSafety?: CloudWorktreeArchiveSafetyPort;
  /**
   * The spend gate before waking a worktree's sandbox to save it (rulings
   * R73, R75): resolves when the user can fund the wake, throws the refusal
   * (work owner, then balance) otherwise. The one funding decision for every
   * wake consent the job records; absent, it records none.
   */
  readonly assertArchiveWakeFundable?: (
    userId: number,
    ownerOrganization: WorkspaceOwnerOrganizationRef | null,
  ) => Promise<void>;
  readonly now: () => Date;
  /** Waits between Core polls; timers by default (tests advance a clock). */
  readonly sleep?: (ms: number) => Promise<void>;
}

/** An explicit choice on a blocked archive (`block.choices`). */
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

/**
 * Where one advance left the job: ARCHIVED, back to READY, waiting for the
 * user's choice, still working (the next request or the sweep goes on), or
 * not this caller's any more (another worker holds the job, or it moved).
 */
export type CloudWorktreeArchiveOutcome =
  | { readonly kind: 'archived' }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'blocked' }
  | { readonly kind: 'pending' }
  | { readonly kind: 'superseded' };

// ---------------------------------------------------------------------------
// The job
// ---------------------------------------------------------------------------

/** A job holding the worktree's lease. `guard` moves as the job writes. */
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
  /** The sandbox's own mount: Core's git `repoId` (never `coreMountId`). */
  readonly coreRepoId: string | null;
}

/** What one pass read under the guard; `step` and `progress` move as it writes. */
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

/** Renews the lease once half of it is spent; false after a takeover. */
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

/** Persists the pass's next step and progress; a stale guard ends the job. */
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

/** Records the intent of an external call before it is made. */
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

/** The job stops for now and resumes no earlier than `ms` from now. */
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

/** Removes one repository's entry from a per-repository record. */
function withoutRepository<T>(
  record: Readonly<Record<string, T>> | undefined,
  repositoryId: string,
): Readonly<Record<string, T>> {
  return Object.fromEntries(
    Object.entries(record ?? {}).filter(([id]) => id !== repositoryId),
  );
}

/** A checkpoint operation the attempt dispatched and has not settled. */
function checkpointUnsettled(
  progress: CloudWorktreeArchiveProgressV1,
): boolean {
  return (
    progress.pendingIntent?.kind === 'checkpoint' ||
    Object.keys(progress.operationIds ?? {}).length > 0
  );
}

/** Reads the row for the job's guard: null once the guard no longer holds. */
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
    // Fail closed: nothing is checkpointed, torn down or stopped on a
    // progress the store did not write.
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

/**
 * Advances the job until it ends, blocks, must wait past the deadline, or
 * its guard is lost. Never throws for a lost guard.
 */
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
    // A lost guard publishes nothing; the new holder reconciles.
    if (error instanceof WorktreeJobGuardError) return { kind: 'superseded' };
    throw error;
  }
}

async function advanceStep(
  job: ArchiveJob,
  pass: ArchivePass,
): Promise<StepResult> {
  const { progress } = pass;
  // A checkpoint Core may still be running is settled before a block or a
  // requested cancel is honored (ruling R58): nothing is released, cancelled
  // or retried while it may write.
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

// ---------------------------------------------------------------------------
// Blocks
// ---------------------------------------------------------------------------

type ArchiveBlockChoices = CloudWorktreeArchiveBlockDto['choices'];

const BEFORE_TEARDOWN_CHOICES: ArchiveBlockChoices = [
  'retry',
  'discard',
  'cancel',
];
/** Once teardown has run, cancel can no longer un-fence the sandbox. */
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
    // Fixed copy only: never a provider or Core message.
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

/** A refused fence: the port's code, with fixed copy (never its text). */
function safetyBlock(
  result: Extract<ArchiveSafetyResult, { kind: 'blocked' }>,
): CloudWorktreeArchiveBlockDto {
  if (result.code === 'cloud-worktree-checkpoint-lfs-unsupported') {
    return archiveBlock(result.code, BEFORE_TEARDOWN_CHOICES);
  }
  // Not transient: no retry is offered, only discard or cancel.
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

/**
 * Persists a block and stops for the user's choice; a held fence stays held.
 * A checkpoint Core may have accepted is never forgotten (ruling R58): its
 * intent and its operation id stay, so every choice waits for it to settle.
 * Callers that know no operation exists under the key (a definitive refusal,
 * a settled operation) clear them first. A requested cancel goes on.
 */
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

/** The pass without a checkpoint intent: no operation exists under its key. */
function withoutCheckpointIntent(pass: ArchivePass): ArchivePass {
  return pass.progress.pendingIntent?.kind === 'checkpoint'
    ? { ...pass, progress: { ...pass.progress, pendingIntent: undefined } }
    : pass;
}

// ---------------------------------------------------------------------------
// FENCED: quiet every writer the web can reach
// ---------------------------------------------------------------------------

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
    // The fence covers another generation than the sample: renew the proof
    // and re-sample under it.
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
  /**
   * A Core continuation fork whose first message never came: nothing runs.
   * Never a rebuilt worktree's replacement session (REG-3022 C3), which is
   * a fresh session, not a fork held for its first message.
   */
  readonly unstartedContinuation: boolean;
}

/**
 * Every Core session a chat of the worktree has held: open tabs, closed and
 * archived tabs, and their superseded (continued-from) sessions.
 */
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
  // The sessions a rebuild's swap reached (a purged predecessor still says
  // how its successor came to be).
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

/** One running turn's interrupt, verified against the guard first. */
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
    // Reconciled by the next read of the session, never assumed stopped.
    log.warn('cloud worktree archive interrupt unresolved', {
      worktreeId: job.worktreeId,
      sessionId,
      error: errorMessage(error),
    });
  }
}

/**
 * Interrupts every running turn of `sessions`. True only when every session
 * already read quiet: an interrupted turn is confirmed on a later read.
 */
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

/**
 * Whether a QUEUED session never took a message (ruling R86), as Core itself
 * records it. Core reports a session started without a message (every web
 * session starts that way, protocol v1 or v2) as QUEUED until its first
 * message arrives, for good if none ever does: a "+" tab never typed into, a
 * worktree made through the API. Its session read then embeds an empty
 * transcript and names no workflow run, so nothing can run in it. Only that
 * counts: an accepted message (a v1 message, or a v2 turn's user message)
 * is in the transcript and is waited on; a bound workflow run, a requested
 * continue, a turn id, or a body without a transcript is never read as quiet.
 *
 * Why this is safe at the fence: it is read on the pass after every execution
 * claim settled, and ARCHIVING admits no new one, so no web path can post a
 * first message after it. A first turn being admitted holds its claim (its
 * handler settles it only after Core accepted or refused the message) and
 * the fence waits for it; the message it posted then shows here.
 */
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

/**
 * Waits for every admitted operation (reaping abandoned claims) and for
 * every session to be quiet, interrupting running turns, before anything is
 * read from the sandbox. The second session pass sees anything a settling
 * claim started after the first.
 */
async function quiesce(
  job: ArchiveJob,
  pass: ArchivePass,
): Promise<StepResult> {
  await recordIntent(job, pass, 'interrupt', intentKey(job, 'interrupt'));
  await quietSessions(job, await listWorktreeSessions(job.worktreeId));
  const row = await readOwnedWorktreeRow(job.userId, job.worktreeExternalId);
  if (row === null) return { next: 'superseded' };
  // Setup was admitted before the archive's lifecycle fence. Its exact
  // terminal receipt may settle that claim; an unknown child keeps it held.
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
  // Sandbox loss never proves that an unresolved child exited. Its claim
  // cannot be reaped by age, including after an explicit discard.
  if (setupUnresolved) {
    if (setupBlock !== null && pass.progress.discarded !== true)
      return blockArchive(job, pass, setupBlock, 'FENCED');
    return WAIT;
  }
  // A terminal receipt may have been published before its handler settled
  // the claim. Reap abandoned handlers here on both healthy and loss paths.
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
  // The second session pass has not confirmed quiescence yet. A discard
  // must return through FENCED even when every execution claim has settled.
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

// ---------------------------------------------------------------------------
// Wake and safety
// ---------------------------------------------------------------------------

type SandboxLife =
  | 'running'
  | 'asleep'
  | 'stopping'
  | 'lost'
  | 'failed'
  | 'starting'
  | 'unknown';

/** The sandbox's state from a non-waking read. */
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
      // Only Core's sticky VM-loss code is a confirmed loss.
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

/**
 * The worktree's git session for the guard's sandbox. The recorded one is
 * read without any Core call. None recorded, starting one attaches the
 * sandbox with an immediate launch, which wakes a sleeping sandbox, so a
 * sleeping one is started on only with wake consent (ruling R56), which an
 * archive the user asked for and could fund has from its start (CAN-6981).
 * A running one needs none (CAN-6417): its start re-reads the sandbox right
 * before it goes out and is withheld if it no longer reads running, and the
 * next pass then asks to wake. Core offers no attach that refuses to launch,
 * so a sandbox that sleeps between that read and Core taking the start is
 * still woken; the archive stops it again at its end. A sandbox Core already
 * reports lost is never started on (ruling R89), and the start goes only to
 * one that reads running or asleep (FS-M2): a failed one blocks as sampling
 * does, and one stopping, starting or unreadable is waited for, never
 * attached to blind.
 */
async function archiveGitSession(
  job: ArchiveJob,
  pass: ArchivePass,
): Promise<{ readonly sessionId: string } | StepResult> {
  const recorded = await readWorktreeGitSession(job.worktreeId);
  if (recorded !== null && recorded.sandboxId === job.guard.coreSandboxId) {
    return { sessionId: recorded.sessionId };
  }
  // Ruling R89: the sandbox is read first, without waking it. One Core
  // already reports lost takes the loss block: waking a lost sandbox leaves
  // Core unable to finish deleting it.
  const life = await readSandboxLife(job);
  if (life === 'lost') return blockArchive(job, pass, SANDBOX_LOST_BLOCK());
  if (life === 'failed') {
    return blockArchive(job, pass, checkpointBlock('sandbox-failed', null));
  }
  const consented = pass.progress.wakeConsent === true;
  if (life === 'asleep' && !consented) {
    // The user chooses whether to wake it.
    return blockArchive(job, pass, WAKE_REQUIRED_BLOCK());
  }
  // Settling, or not known to be alive or lost: never attached to blind.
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
    // It slept (or stopped reading running) since the read: the next pass
    // reads it again and asks to wake.
    if (error instanceof WorktreeGitSessionStartWithheldError) return WAIT;
    if (!(error instanceof WorktreeGitSessionError)) throw error;
    switch (error.reason) {
      case 'start-unresolved':
      case 'account-unavailable':
        // The same key replays on the next pass.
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

/**
 * One `git/status` read through the worktree's git session, verified against
 * the guard first. `wake` is true only from `wakeThroughStatus`, or as the
 * owner of the job's own draining fence (`archiveFenceId`).
 */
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

/**
 * The billable wake, only with the user's consent and its intent recorded:
 * a status read with `wake` that resumes the sleeping sandbox. Its one caller
 * reads the sandbox without waking it first and wakes only a STOPPED one,
 * never one Core reports lost (ruling R89).
 */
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

/** What one status read says about every repository of the worktree. */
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

/**
 * Samples the checkout the checkpoint is pinned to, never waking without
 * consent: a sleeping sandbox blocks for the user's choice, a lost one
 * blocks with its loss, and with consent the wake goes through the status
 * read so the sample (and so the receipt) is the woken generation's.
 */
async function sampleCheckout(
  job: ArchiveJob,
  pass: ArchivePass,
): Promise<StepResult> {
  const session = await archiveGitSession(job, pass);
  if ('next' in session) return session;
  // Under the job's own draining fence the read is the owner's wake: Core
  // stopped the sandbox to drain it, and the sample before the fence already
  // took the consent rule (it read the sandbox running, or woke it with
  // consent). The fence then pins the generation this read woke.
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
      // A sandbox Core lost answers its own way; it is never woken (R89).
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

/**
 * The fence id Core admits as the archive's own (`archiveFenceId`), once the
 * job holds a fence that drained the sandbox.
 */
function ownerFenceId(job: ArchiveJob, pass: ArchivePass): string | undefined {
  return job.safety.drainsSandbox === true
    ? pass.progress.safety?.fenceId
    : undefined;
}

/**
 * The C0 fence for this attempt, with its intent recorded first. A port
 * failure waits like a fence still draining: the intent stays, so a cancel
 * releases whatever the acquire took.
 */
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

/**
 * The acquire can land after this worker lost the job (a slow call outlasting
 * its lease). A replacement worker of the same attempt adopts the attempt's
 * fence, so it is kept; once the attempt itself is over (cancelled, retried,
 * finished) nothing else will release it, so this worker does, then stops.
 */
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

/** Releases a fence; false (logged) when the port could not confirm it. */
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

/**
 * An acquire that may have landed without its answer (its intent is still
 * recorded, no fence is): taken again, same attempt, and whatever it holds or
 * drains is released. False when the release is deferred, including when the
 * port fails to answer the re-acquire.
 */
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

/** Whether the held fence still holds; a port failure is not a yes. */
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

/** Takes the C0 fence for the sampled generation, or blocks without one. */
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
    // A draining fence stopped the sandbox: sample again under it.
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

/**
 * Drift (HEAD, branch or generation) under the attempt: the proof is renewed
 * (the fence released, a new one taken after a new sample), bounded per
 * attempt. `repository` moves to its next checkpoint key.
 */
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
    // Reached only after a refusal or a settled operation: nothing runs
    // under the key any more.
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
  // A draining fence still admits only this job, so it is kept: releasing it
  // would leave the drained sandbox asleep and ask the person to wake it.
  // The re-sample under it re-pins the generation (or is refused when Core
  // no longer holds it).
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

// ---------------------------------------------------------------------------
// CHECKPOINTING
// ---------------------------------------------------------------------------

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

/** The fence holds for the next irreversible step, or the user discarded. */
async function fenceHeld(job: ArchiveJob, pass: ArchivePass): Promise<boolean> {
  if (pass.progress.discarded === true) return true;
  const { safety } = pass.progress;
  return safety !== undefined && verifyFence(job, safety);
}

/** The pinned facts one repository's checkpoint needs, or an Error. */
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

/**
 * The one checkpoint POST: its key and entry persisted first, the guard and
 * the fence verified immediately before. A lost answer keeps the intent; the
 * next pass replays the same key and body.
 */
async function dispatchCheckpoint(
  job: ArchiveJob,
  pass: ArchivePass,
  repository: ArchiveRepository,
  entry: CloudWorktreeArchiveCheckpointProgress,
): Promise<{ readonly operation: CoreGitOperation } | StepResult> {
  const facts = pinned(pass, repository);
  const key = checkpointKey(job, repository, entry.sub);
  // A key already recorded may have reached Core with its answer lost. It is
  // sent again, same key and body, only to learn that operation (ruling
  // R58), so the fence does not gate it; a success it settles into still
  // counts only while the fence holds. A new key is gated by the fence.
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
    // Nothing was sent under the new key.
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
    // Core holds this operation under the key: it is followed to a terminal
    // state like any other, and its receipt is refused there.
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

/** A checkpoint POST that did not answer with an operation. */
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
    // Refused before anything ran: no operation exists under the key.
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
    // Refused before anything ran: the same key is sent again later.
    return waitUntilLater(job, pass, busyRetryAfterMs(error));
  }
  if (
    status === 409 &&
    code !== null &&
    (ASLEEP_CODES.has(code) || code === 'SANDBOX_PROVIDER_GENERATION_MISMATCH')
  ) {
    // The sandbox slept or its generation moved since the sample: renew the
    // proof and re-sample, on a new key (the body changes).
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
    // The POST may have been accepted: the intent stays for a replay.
    return waitUntilLater(job, pass, REPLAY_BACKOFF_MS);
  }
  // A definitive refusal: no operation exists under the key.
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

/** Reads a dispatched checkpoint operation back; never wakes. */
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
      // The operation Core acknowledged is gone: its outcome is unknown.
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

/** The receipt a SUCCEEDED operation proves, or null when it proves nothing. */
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

/** Settles one terminal (or still running) checkpoint operation. */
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
      // Terminal, but without a verified receipt its outcome is unknown.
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
  // A success counts only while the fence still holds.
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

/**
 * The checkpoint of this attempt Core may still be running: an operation id
 * not yet settled, or a recorded key whose POST may have been accepted.
 */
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

/**
 * Settles the checkpoint Core may still be running before a block or a
 * requested cancel is honored (ruling R58): the recorded key is replayed to
 * learn its operation, which is polled to a terminal state. Nothing new is
 * dispatched. With no block it settles as usual; under a block it is only
 * reconciled: the block stays, and a success is not counted while the user's
 * choice is pending.
 */
async function settleOutstandingCheckpoint(
  job: ArchiveJob,
  pass: ArchivePass,
): Promise<StepResult> {
  const outstanding = outstandingCheckpoint(job, pass);
  if (outstanding === null) {
    // A recorded key that names no repository of this attempt.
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

/**
 * Settles an outstanding checkpoint within the request's budget before a
 * choice that would act on the attempt. Still unsettled at the deadline: the
 * choice is refused with `cloud-worktree-archiving` (`operation-settling`)
 * and the client asks again.
 */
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

/** Checkpoint refusals the user can act on, by Core code. */
const CHECKPOINT_FAILURE_REASONS: Readonly<Record<string, string>> = {
  GIT_CHECKPOINT_PUSH_REJECTED: 'push-rejected',
  GIT_CREDENTIALS_UNAVAILABLE: 'credentials-unavailable',
  GIT_CHECKPOINT_UNSUPPORTED_STATE: 'unsupported-state',
  GIT_INDEX_UNMERGED: 'index-unmerged',
  GIT_HEAD_UNBORN: 'head-unborn',
};

/** Allowlisted details of a failed git operation. */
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
    // Reconcile the checkout under the held fence, then one new key.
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
    // Core settled the key as a barrier: a new key, after the backoff.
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
    // Core refused an LFS-filtered tree: nothing was saved.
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

// ---------------------------------------------------------------------------
// TEARDOWN
// ---------------------------------------------------------------------------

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

/**
 * The fence for the next irreversible step: the held one verified, the
 * explicit discard, or (after a retry of a lost fence) a new one for this
 * attempt. False when there is none; a wait while a new one drains.
 */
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
    // Nothing dispatched yet: the fence (or the discard) first, and nothing
    // is torn down on a sandbox that is not running (never a wake).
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

/**
 * The one teardown POST under `teardown:<id>:<attempt>`: intent first, the
 * guard verified immediately before. Core replays the same key, so a lost
 * answer never runs the hooks twice.
 */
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
      // Termination not confirmed yet: pending, the same key later.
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
      // Ambiguous dispatch: the same key replays later.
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

/**
 * Why a teardown that Core ended unsuccessfully is a warning (ruling R55). An
 * exit code confirms the hooks' process exited. Without one (FAILED,
 * CANCELLED or TIMED_OUT and no exit), its termination is unconfirmed: the
 * job still goes on to the stop, which ends the provider session and any
 * live child, and ARCHIVED still waits for a confirmed stopped read. The
 * reason outlives the job on the archive outcome.
 */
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

// ---------------------------------------------------------------------------
// STOPPING → ARCHIVED
// ---------------------------------------------------------------------------

/**
 * Confirms the stop by the sandbox's own state, requesting it while the
 * sandbox still runs. A stop answer (or its loss) proves nothing; neither do
 * transport errors, 5xx or a FAILED state that is not Core's confirmed loss.
 */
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

/**
 * The stop request: the fence (or the discard) and then the guard confirmed
 * immediately before it, its intent recorded. Its answer is not trusted; the
 * next pass reads the state.
 */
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

/** The terminal write, after the fence held through the stop is released. */
async function finishArchive(
  job: ArchiveJob,
  pass: ArchivePass,
): Promise<StepResult> {
  const { safety } = pass.progress;
  // The sandbox is stopped, but a fence left held would refuse its next
  // wake (the worktree's restore): an unconfirmed release waits.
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

// ---------------------------------------------------------------------------
// Explicit choices
// ---------------------------------------------------------------------------

/**
 * Back to READY, only before teardown and once nothing is outstanding: an
 * unsettled checkpoint is reconciled first (the fence stays meanwhile), a
 * fence taken or possibly taken is released, and the CAS ends the job.
 */
async function cancelArchive(
  job: ArchiveJob,
  pass: ArchivePass,
): Promise<StepResult> {
  if (!isCancellableStep(pass.step)) throw cloudWorktreeChanged();
  // Recorded before any cleanup, so a deferred release or a failed call
  // never lets a later pass carry on with the archive.
  if (pass.progress.cancelRequested !== true) {
    await persist(job, pass, pass.step, {
      ...pass.progress,
      cancelRequested: true,
    });
  }
  if (checkpointUnsettled(pass.progress)) {
    // Settle the operation first; the cancel follows on a later pass.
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

/** A choice only counts when the current block offers it. */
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
  /** A retry is asking to archive again: its new attempt's wake consent. */
  retryWakeConsent = false,
): Promise<StepResult> {
  if (choice !== 'cancel' && checkpointUnsettled(pass.progress)) {
    // Ruling R58: a retry, discard or wake waits for the checkpoint Core may
    // still be running (a cancel waits durably instead, `cancelRequested`).
    return applyChoice(
      job,
      await settleBeforeChoice(job, pass),
      choice,
      retryWakeConsent,
    );
  }
  switch (choice) {
    case 'cancel': {
      // Cancel is also accepted while still working before teardown, but a
      // block must offer it.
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
      // The same attempt re-takes a draining fence by its id: Core refuses a
      // released id, so it is kept rather than released and re-acquired.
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
        // A new attempt: new keys, nothing of the old one reused.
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
      // Retain cleanup ownership while the same attempt re-takes its fence.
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

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

/** What a job needs from the row besides its guard. */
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

/**
 * Advances the archive job of `worktreeId` for a caller already holding its
 * lease (`guard`) until `deadlineMs` (epoch ms): the job ends (ARCHIVED, or
 * READY after a cancel), blocks for the user, or answers pending. The lease
 * stays the caller's to release.
 */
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

/**
 * Takes the lease of an ARCHIVING worktree and advances its job (the sweep's
 * and a repeated start's entry). Honors the durable next-attempt time; never
 * applies a choice, so a blocked archive stays blocked.
 */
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
  /** The aggregate `revision` the caller saw, when it names one (CAN-4158). */
  readonly expectedAggregateRevision?: number;
}

/** Continues only the owner's observed archive; never starts or chooses. */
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

/** The request to start (or nudge) a worktree's archive. */
export interface CloudWorktreeArchiveStart {
  readonly userId: number;
  readonly worktreeExternalId: string;
  /** The `lifecycleRevision` the caller acted on. */
  readonly expectedRevision: number;
  /**
   * The user's explicit consent to wake (bill) a sleeping sandbox to save
   * it. Funded here, like the consent an archive gives on its own: an
   * explicit wake the user cannot fund is refused with that refusal, while
   * an archive without one records no consent instead (CAN-6981).
   */
  readonly wake?: boolean;
  /**
   * No user asked for this archive (a former member's worktrees): it records
   * no wake consent, so a sleeping sandbox blocks for a choice.
   */
  readonly system?: boolean;
  /** The aggregate `revision` the caller saw, when it names one (CAN-4158). */
  readonly expectedAggregateRevision?: number;
}

/**
 * Whether an archive a user asked for may wake its sleeping sandbox to save
 * it: asking to archive is consent (CAN-6981), within what the user can fund
 * (R73, R75). The only place the job decides funding: a caller's `wake` flag
 * is never taken as funded. Fails closed: an explicit wake the gate refuses,
 * or cannot read, is refused with it; an archive that only asked records no
 * consent, so a sleeping sandbox blocks for the wake choice. An archive no
 * one asked for (`system`) never consents.
 */
async function consentsToArchiveWake(
  deps: CloudWorktreeArchiveDependencies,
  input: Pick<CloudWorktreeArchiveStart, 'userId' | 'wake' | 'system'>,
  row: Pick<OwnedWorktreeRow, 'cloudWorkspace'>,
): Promise<boolean> {
  if (input.system === true) return false;
  const gate = deps.assertArchiveWakeFundable;
  if (gate === undefined) {
    // A wiring without the gate can fund nothing.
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

/**
 * An archive paused only because it may not wake its sleeping sandbox: one
 * the user asks for again takes the wake choice instead of showing the
 * pause again (CAN-6981).
 */
function pausedForWake(row: { readonly archiveProgress: unknown }): boolean {
  return (
    parseCloudWorktreeArchiveProgress(row.archiveProgress)?.block?.code ===
    'cloud-worktree-wake-required'
  );
}

/**
 * A request to archive a worktree already archiving: the job goes on as it
 * stands, unless it is paused only to ask to wake, which the request
 * answers through the wake choice when it consents. A choice that lost a
 * race (another tab chose, a worker holds the lease) resumes instead.
 */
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

/**
 * Starts the owner's worktree archive: under the project lock and then the
 * worktree lock, re-reading ownership, the parent and the row, a READY
 * worktree at `expectedRevision` is fenced (ARCHIVING, a new attempt, the
 * lease) and advanced within the request's budget. A worktree already
 * archiving is advanced (the revision it moved to is not required); one
 * already archived answers so. Not found for another owner's or a purged
 * one; a typed refusal for a worktree whose setup is unfinished or whose
 * recovery runs.
 */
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
    // Before the revision check: a combine's claim moved it.
    await assertWorktreeNotCombiningLocked(tx, current.activeCombineId);
    // Raced with another start: that fence is this request's too.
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
      // A setup that never finished is cancelled, not archived (C1); a
      // worktree whose VM is ARCHIVED already is retained by the lifecycle.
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
    // Another job holds the worktree's lease: still settling, try again.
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

/** The user's explicit choice on an archive, for the attempt they saw. */
export interface CloudWorktreeArchiveChoiceRequest {
  readonly userId: number;
  readonly worktreeExternalId: string;
  readonly expectedArchiveAttempt: number;
  readonly choice: CloudWorktreeArchiveChoice;
}

/**
 * Applies the owner's choice to the archive attempt they saw, under the
 * job's lease: one the current block offers (retry, discard, wake), or a
 * cancel before teardown. Then advances within the request's budget. A
 * stale attempt, a choice not offered, or a cancel after teardown is
 * `cloud-worktree-changed`; a lease another worker holds answers
 * `cloud-worktree-archiving` with when to try again.
 */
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
  // A retry starts a new attempt, asked for as the archive was (CAN-6981).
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
