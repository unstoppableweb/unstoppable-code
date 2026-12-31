import {
  CORE_CONTRACT_VIOLATION,
  CoreApiError,
} from '@/lib/agentic-core/core-facade';
import type { CoreGitStatus } from '@/lib/agentic-core/types';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { CloudNotFoundError } from './cloud-errors';
import { isCoreGitBranchName } from './cloud-worktree-contracts';
import { CloudWorktreeError } from './cloud-worktree-errors';
import {
  ensureWorktreeGitSession,
  readWorktreeGitSession,
  WorktreeGitSessionError,
} from './cloud-worktree-git-session';
import {
  WORKTREE_JOB_LEASE_MS,
  WorktreeJobGuardError,
  type WorktreeJobGuard,
} from './cloud-worktree-jobs';
import {
  ASLEEP_CODES,
  COMMIT_SHA,
  errorMessage,
  MISSING_CHECKOUT_CODES,
  NOT_READY_GIT_CODES,
  readWorktreeContext,
  releaseLease,
  singleUserOwnedMount,
  sleepFor,
  type CloudWorktreeRecoveryCorePort,
  type CloudWorktreeRecoveryDependencies,
} from './cloud-worktree-recovery';
import {
  acquireWorktreeJobLease,
  assertWorktreeJobGuardHeld,
  lockCloudWorktree,
  readWorktreeRepositoryMounts,
  recordWorktreeRepositoryMountLocked,
  recordWorktreeSandboxLossLocked,
  recordWorktreeSandboxVerifiedLocked,
  type WorktreeObservedCheckout,
  type WorktreeRepositoryMountRow,
} from './cloud-worktree-store';
import { lockCloudWorkspace } from './cloud-workspace-lock';
import { mountForRepository } from './core-wire';

import { hasWorktreeSetupAttempt } from './cloud-worktree-setup-status';

const log = loggerFor('cloud-worktree-verification');

export type CloudWorktreeVerification =
  | { readonly kind: 'verified'; readonly generation: string }
  | { readonly kind: 'deferred' }
  | { readonly kind: 'unknown'; readonly reason: string }
  | { readonly kind: 'lost'; readonly code: string }
  | { readonly kind: 'busy' }
  | {
      readonly kind: 'skipped';
      readonly reason:
        | 'not-active'
        | 'recovering'
        | 'not-recoverable'
        | 'no-sandbox';
    };

interface VerifyJob {
  readonly deps: CloudWorktreeRecoveryDependencies;
  readonly worktreeId: number;
  readonly workspaceId: number;
  readonly coreAccountId: string;
  readonly guard: WorktreeJobGuard;
  readonly wake: boolean;
  readonly signal: AbortSignal | undefined;
}

const WAKE_SETTLE_POLLS = 20;
const WAKE_SETTLE_INTERVAL_MS = 1_000;

const SETTLED_SANDBOX_STATUSES: ReadonlySet<string> = new Set([
  'READY',
  'STOPPED',
  'FAILED',
  'DELETED',
]);

function lossOf(detail: SandboxDetail): string | null {
  if (detail.status === 'DELETED') return 'SANDBOX_DELETED';
  if (
    detail.status === 'FAILED' &&
    detail.errorCode === 'SANDBOX_RECOVERY_NEEDED'
  ) {
    return 'SANDBOX_RECOVERY_NEEDED';
  }
  return detail.projectMounts.some(
    (mount) =>
      mount.errorCode !== null && MISSING_CHECKOUT_CODES.has(mount.errorCode),
  )
    ? 'SANDBOX_CHECKOUT_MISSING'
    : null;
}

async function markLost(
  job: VerifyJob,
  code: string,
): Promise<CloudWorktreeVerification> {
  const recorded = await prisma.$transaction(async (tx) => {
    await lockCloudWorkspace(tx, job.workspaceId);
    await lockCloudWorktree(tx, job.worktreeId, job.workspaceId);
    return recordWorktreeSandboxLossLocked(tx, job.guard, {
      code,
      now: job.deps.now(),
    });
  });
  if (!recorded) return { kind: 'unknown', reason: 'guard-lost' };
  log.warn('cloud worktree sandbox loss confirmed', {
    worktreeId: job.worktreeId,
    sandboxId: job.guard.coreSandboxId,
    code,
  });
  return { kind: 'lost', code };
}

type VerifySandboxRead =
  | {
      readonly kind: 'read';
      readonly sandboxId: string;
      readonly detail: SandboxDetail;
    }
  | { readonly kind: 'done'; readonly result: CloudWorktreeVerification };

export type SandboxDetail = Awaited<
  ReturnType<CloudWorktreeRecoveryCorePort['getSandbox']>
>;

async function probeSandbox(job: VerifyJob): Promise<VerifySandboxRead> {
  const sandboxId = job.guard.coreSandboxId;
  if (sandboxId === null) {
    return { kind: 'done', result: { kind: 'skipped', reason: 'no-sandbox' } };
  }
  await assertWorktreeJobGuardHeld(job.guard);
  let detail: SandboxDetail;
  try {
    detail = await job.deps.core.getSandbox(
      job.coreAccountId,
      sandboxId,
      job.signal === undefined ? undefined : { signal: job.signal },
    );
  } catch (error) {
    if (
      error instanceof CoreApiError &&
      error.status === 404 &&
      error.code !== CORE_CONTRACT_VIOLATION
    ) {
      return { kind: 'done', result: await markLost(job, 'SANDBOX_NOT_FOUND') };
    }
    log.warn('cloud worktree verification could not read its sandbox', {
      worktreeId: job.worktreeId,
      status: error instanceof CoreApiError ? error.status : null,
      code: error instanceof CoreApiError ? (error.code ?? null) : null,
      error: errorMessage(error),
    });
    return {
      kind: 'done',
      result: { kind: 'unknown', reason: 'sandbox-unreadable' },
    };
  }
  if (detail.status === 'DELETED') {
    return { kind: 'done', result: await markLost(job, 'SANDBOX_DELETED') };
  }
  if (detail.status === 'FAILED') {
    return {
      kind: 'done',
      result:
        detail.errorCode === 'SANDBOX_RECOVERY_NEEDED'
          ? await markLost(job, 'SANDBOX_RECOVERY_NEEDED')
          : { kind: 'unknown', reason: 'sandbox-failed' },
    };
  }
  if (
    detail.projectMounts.some(
      (mount) =>
        mount.errorCode !== null && MISSING_CHECKOUT_CODES.has(mount.errorCode),
    )
  ) {
    return {
      kind: 'done',
      result: await markLost(job, 'SANDBOX_CHECKOUT_MISSING'),
    };
  }
  if (detail.status !== 'READY' && !job.wake) {
    return {
      kind: 'done',
      result:
        detail.status === 'STOPPED' || detail.status === 'STOPPING'
          ? { kind: 'deferred' }
          : { kind: 'unknown', reason: 'sandbox-starting' },
    };
  }
  return { kind: 'read', sandboxId, detail };
}

async function verificationSession(job: VerifyJob): Promise<string | null> {
  const recorded = await readWorktreeGitSession(job.worktreeId);
  if (recorded !== null && recorded.sandboxId === job.guard.coreSandboxId) {
    return recorded.sessionId;
  }
  if (!job.wake) return null;
  if (job.signal?.aborted === true) return null;
  try {
    const session = await ensureWorktreeGitSession(job.worktreeId, job.guard);
    return session.sessionId;
  } catch (error) {
    if (!(error instanceof WorktreeGitSessionError)) throw error;
    log.warn('cloud worktree verification has no git session', {
      worktreeId: job.worktreeId,
      reason: error.reason,
    });
    return null;
  }
}

async function ensureRepositoryMounts(
  job: VerifyJob,
  detail: SandboxDetail,
  repositories: readonly WorktreeRepositoryMountRow[],
): Promise<readonly { id: number; coreRepoId: string }[] | null> {
  const known: { id: number; coreRepoId: string }[] = [];
  for (const repository of repositories) {
    if (repository.coreRepoId !== null) {
      known.push({ id: repository.id, coreRepoId: repository.coreRepoId });
      continue;
    }
    const mount =
      repositories.length === 1
        ? singleUserOwnedMount(detail)
        : (mountForRepository(detail, repository.subdirectoryName)
            ?.externalId ?? null);
    if (mount === null) return null;
    const recorded = await prisma.$transaction(async (tx) => {
      await lockCloudWorktree(tx, job.worktreeId, null);
      return recordWorktreeRepositoryMountLocked(
        tx,
        job.guard,
        repository.id,
        mount,
      );
    });
    if (!recorded) return null;
    known.push({ id: repository.id, coreRepoId: mount });
  }
  return known;
}

type SettledSandboxRead =
  | { readonly kind: 'settled'; readonly detail: SandboxDetail }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'unsettled' };

async function settledOutcome(
  job: VerifyJob,
  read: SettledSandboxRead,
): Promise<
  | { readonly kind: 'decided'; readonly result: CloudWorktreeVerification }
  | { readonly kind: 'settled'; readonly detail: SandboxDetail }
> {
  const decided = (
    result: CloudWorktreeVerification,
  ): {
    readonly kind: 'decided';
    readonly result: CloudWorktreeVerification;
  } => ({
    kind: 'decided',
    result,
  });
  if (read.kind === 'not-found') {
    return decided(await markLost(job, 'SANDBOX_NOT_FOUND'));
  }
  if (read.kind === 'unsettled') {
    return decided({ kind: 'unknown', reason: 'sandbox-starting' });
  }
  const loss = lossOf(read.detail);
  if (loss !== null) return decided(await markLost(job, loss));
  if (read.detail.status === 'FAILED') {
    return decided({ kind: 'unknown', reason: 'sandbox-failed' });
  }
  if (read.detail.status !== 'READY' && read.detail.status !== 'STOPPED') {
    return decided({ kind: 'unknown', reason: 'sandbox-starting' });
  }
  return read;
}

async function verifyCheckout(
  job: VerifyJob,
  sandboxId: string,
  detail: SandboxDetail,
): Promise<CloudWorktreeVerification> {
  const repositories = await readWorktreeRepositoryMounts(job.worktreeId);
  const sessionId = await verificationSession(job);
  if (sessionId === null) return { kind: 'unknown', reason: 'no-git-session' };
  const mounts = await ensureRepositoryMounts(job, detail, repositories);
  if (mounts === null) return { kind: 'unknown', reason: 'mount-unknown' };
  await assertWorktreeJobGuardHeld(job.guard);
  const settledSandbox = async (): Promise<SettledSandboxRead> => {
    for (let poll = 0; poll < WAKE_SETTLE_POLLS; poll += 1) {
      if (job.signal?.aborted === true) return { kind: 'unsettled' };
      let current: SandboxDetail;
      try {
        current = await job.deps.core.getSandbox(
          job.coreAccountId,
          sandboxId,
          job.signal === undefined ? undefined : { signal: job.signal },
        );
      } catch (error) {
        return error instanceof CoreApiError &&
          error.status === 404 &&
          error.code !== CORE_CONTRACT_VIOLATION
          ? { kind: 'not-found' }
          : { kind: 'unsettled' };
      }
      if (
        SETTLED_SANDBOX_STATUSES.has(current.status) ||
        lossOf(current) !== null
      ) {
        return { kind: 'settled', detail: current };
      }
      await sleepFor(job.deps, WAKE_SETTLE_INTERVAL_MS);
    }
    return { kind: 'unsettled' };
  };
  let wake = false;
  if (job.wake && detail.status !== 'READY') {
    const before = await settledOutcome(job, await settledSandbox());
    if (before.kind === 'decided') return before.result;
    wake = before.detail.status === 'STOPPED';
  }
  let status: CoreGitStatus;
  try {
    status = await job.deps.core.getSessionGitStatus(
      job.coreAccountId,
      sessionId,
      { key: 'cloud', wake },
      job.signal === undefined ? undefined : { signal: job.signal },
    );
  } catch (error) {
    const code = error instanceof CoreApiError ? (error.code ?? null) : null;
    if (
      wake &&
      error instanceof CoreApiError &&
      error.status === 409 &&
      code !== null &&
      (NOT_READY_GIT_CODES.has(code) || ASLEEP_CODES.has(code))
    ) {
      const after = await settledOutcome(job, await settledSandbox());
      if (after.kind === 'decided') return after.result;
      if (after.detail.status !== 'READY') {
        return { kind: 'unknown', reason: 'sandbox-starting' };
      }
      return verifyCheckout({ ...job, wake: false }, sandboxId, after.detail);
    }
    if (
      error instanceof CoreApiError &&
      error.status === 409 &&
      code !== null
    ) {
      if (MISSING_CHECKOUT_CODES.has(code)) {
        return markLost(job, 'SANDBOX_CHECKOUT_MISSING');
      }
      if (code === 'SANDBOX_RECOVERY_NEEDED') {
        return markLost(job, 'SANDBOX_RECOVERY_NEEDED');
      }
      if (ASLEEP_CODES.has(code)) return { kind: 'deferred' };
    }
    log.warn('cloud worktree verification git status failed', {
      worktreeId: job.worktreeId,
      status: error instanceof CoreApiError ? error.status : null,
      code,
      error: errorMessage(error),
    });
    return { kind: 'unknown', reason: 'git-status-failed' };
  }
  if (status.sandboxId !== job.guard.coreSandboxId) {
    return { kind: 'unknown', reason: 'sampled-another-sandbox' };
  }
  const checkouts: WorktreeObservedCheckout[] = [];
  for (const repository of mounts) {
    const entry = status.repositories.find(
      (candidate) => candidate.repoId === repository.coreRepoId,
    );
    if (entry === undefined) {
      return { kind: 'unknown', reason: 'checkout-unreadable' };
    }
    if (entry.state === 'ERROR') {
      if (MISSING_CHECKOUT_CODES.has(entry.error.code)) {
        return markLost(job, 'SANDBOX_CHECKOUT_MISSING');
      }
      return {
        kind: 'unknown',
        reason: NOT_READY_GIT_CODES.has(entry.error.code)
          ? 'checkout-not-ready'
          : 'git-status-failed',
      };
    }
    if (entry.headSha === null || !COMMIT_SHA.test(entry.headSha)) {
      return { kind: 'unknown', reason: 'head-unreadable' };
    }
    checkouts.push({
      worktreeRepositoryId: repository.id,
      headSha: entry.headSha,
      branchName:
        entry.branch !== null && isCoreGitBranchName(entry.branch)
          ? entry.branch
          : null,
      upstreamRef: entry.upstream,
    });
  }
  const recorded = await prisma.$transaction(async (tx) => {
    await lockCloudWorkspace(tx, job.workspaceId);
    await lockCloudWorktree(tx, job.worktreeId, job.workspaceId);
    return recordWorktreeSandboxVerifiedLocked(tx, job.guard, {
      generation: status.generation,
      checkouts,
    });
  });
  if (!recorded) return { kind: 'unknown', reason: 'guard-lost' };
  return { kind: 'verified', generation: status.generation };
}

export interface CloudWorktreeVerificationSkipFacts {
  readonly state: string;
  readonly archivedAt: Date | null;
  readonly purgedAt: Date | null;
  readonly recoveryProgress: unknown;
  readonly sandboxRecoveryNeededAt: Date | null;
  readonly sandboxRecoveryErrorCode: string | null;
  readonly coreSandboxId: string | null;
  readonly cloudWorkspace: {
    readonly archivedAt: Date | null;
    readonly purgedAt: Date | null;
  };
}

export function verificationSkipOf(
  row: CloudWorktreeVerificationSkipFacts,
): CloudWorktreeVerification | null {
  if (
    row.purgedAt !== null ||
    row.archivedAt !== null ||
    row.cloudWorkspace.archivedAt !== null ||
    row.cloudWorkspace.purgedAt !== null
  ) {
    return { kind: 'skipped', reason: 'not-active' };
  }
  if (row.recoveryProgress !== null) {
    return { kind: 'skipped', reason: 'recovering' };
  }
  if (row.sandboxRecoveryNeededAt !== null) {
    return { kind: 'lost', code: row.sandboxRecoveryErrorCode ?? 'unknown' };
  }
  if (row.state !== 'READY' && row.state !== 'ARCHIVED') {
    return { kind: 'skipped', reason: 'not-recoverable' };
  }
  if (row.coreSandboxId === null) {
    return { kind: 'skipped', reason: 'no-sandbox' };
  }
  return null;
}

export async function verifyCloudWorktreeSandboxJob(
  deps: CloudWorktreeRecoveryDependencies,
  worktreeId: number,
  options: {
    readonly wake: boolean;
    readonly signal?: AbortSignal;
    readonly setupPreparation?: boolean;
  },
): Promise<CloudWorktreeVerification> {
  const row = await prisma.cloudWorktree.findUnique({
    where: { id: worktreeId },
    include: {
      cloudWorkspace: { select: { archivedAt: true, purgedAt: true } },
    },
  });
  if (row === null) return { kind: 'skipped', reason: 'not-active' };
  const skip = verificationSkipOf(row);
  if (skip !== null) return skip;
  const context = await readWorktreeContext(worktreeId);
  if (context === null) return { kind: 'skipped', reason: 'not-active' };
  let lease: Awaited<ReturnType<typeof acquireWorktreeJobLease>>;
  try {
    lease = await acquireWorktreeJobLease(
      worktreeId,
      deps.now(),
      WORKTREE_JOB_LEASE_MS,
    );
  } catch (error) {
    if (
      error instanceof CloudWorktreeError &&
      error.code === 'cloud-worktree-combining'
    ) {
      return { kind: 'busy' };
    }
    if (
      error instanceof CloudWorktreeError ||
      error instanceof CloudNotFoundError
    ) {
      return { kind: 'skipped', reason: 'not-active' };
    }
    throw error;
  }
  if (!('token' in lease)) return { kind: 'busy' };
  const job: VerifyJob = {
    deps,
    worktreeId,
    workspaceId: context.workspaceId,
    coreAccountId: context.coreAccountId,
    guard: lease.guard,
    wake: options.wake,
    signal: options.signal,
  };
  try {
    if (options.setupPreparation) {
      const current = await prisma.cloudWorktree.findUnique({
        where: { id: worktreeId },
        select: { provisioningProgress: true },
      });
      if (current === null || hasWorktreeSetupAttempt(current))
        return { kind: 'busy' };
    }
    const probe = await probeSandbox(job);
    if (probe.kind === 'done') return probe.result;
    return await verifyCheckout(job, probe.sandboxId, probe.detail);
  } catch (error) {
    if (error instanceof WorktreeJobGuardError) {
      return { kind: 'unknown', reason: 'guard-lost' };
    }
    throw error;
  } finally {
    await releaseLease(worktreeId, lease.token);
  }
}
