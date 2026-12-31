import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/prisma';
import { loggerFor } from '@/lib/logger';
import { Prisma } from '../../../generated/client';
import type { RetiredWorktreeCleanupOutcome } from './cloud-worktree-retired-cleanup';
import type { CloudWorktreeVerification } from './cloud-worktree-verification';

const log = loggerFor('cloud-worktree-reconcile');

export const JOB_ITEM_BUDGET_MS = 20_000;

export const JOB_BACKOFF_BASE_MS = 60 * 60_000;
export const JOB_BACKOFF_MAX_MS = 24 * 60 * 60_000;

export type CloudWorktreeReconcileStep =
  | 'cleanup'
  | 'refs'
  | 'renames'
  | 'jobs'
  | 'pulls'
  | 'loss';

export type CloudWorktreeJobKind =
  | 'provisioning'
  | 'first-chat'
  | 'archive'
  | 'recovery';

export interface CloudWorktreeReconcileCandidate {
  readonly id: number;
  readonly retryToken?: string | null;
  readonly externalId: string;
  readonly accountId: number;
  readonly stamp: string;
  readonly job: CloudWorktreeJobKind | null;
  readonly backoffFailures: number;
}

export interface CloudWorktreeReconcileKeyset {
  readonly stamp: string;
  readonly id: number;
}

export interface CloudWorktreeReconcilePageQuery {
  readonly step: CloudWorktreeReconcileStep;
  readonly passStart: Date;
  readonly now: Date;
  readonly after: CloudWorktreeReconcileKeyset | null;
  readonly take: number;
}

export interface CloudWorktreeJobBackoff {
  readonly job: CloudWorktreeJobKind;
  readonly failures: number;
  readonly until: Date;
  readonly code: string;
}

export interface CloudWorktreeReconcileStamp {
  readonly step: CloudWorktreeReconcileStep;
  readonly retryToken?: string | null;
  readonly worktreeId: number;
  readonly at: Date;
  readonly backoff?: CloudWorktreeJobBackoff | null;
}

export interface CloudWorktreeReconcileOutcome {
  readonly kind: string;
  readonly retryToken?: string | null;
  readonly resetsAt?: Date;
  readonly job?: CloudWorktreeJobKind;
  readonly code?: string;
  readonly retryable?: boolean;
}

export type CloudWorktreeSweptCreateOutcome =
  | { readonly kind: 'completed' }
  | { readonly kind: 'pending' }
  | { readonly kind: 'failed'; readonly code: string }
  | {
      readonly kind: 'blocked';
      readonly reason: string;
      readonly job: 'provisioning' | 'first-chat';
      readonly retryToken?: string | null;
      readonly resetsAt?: Date;
    }
  | { readonly kind: 'skipped'; readonly reason: string };

export interface CloudWorktreeReconcileJobs {
  resumeCloudWorktreeProvisioning(
    worktreeId: number,
    options: { readonly deadlineMs: number },
  ): Promise<CloudWorktreeSweptCreateOutcome>;
  resumeCloudWorktreeArchive(
    worktreeId: number,
    options: { readonly deadlineMs: number },
  ): Promise<{ readonly kind: string }>;
  resumeCloudWorktreeRecovery(
    worktreeId: number,
    options: { readonly deadlineMs: number },
  ): Promise<{ readonly kind: string }>;
  cleanupRetiredCloudWorktreeResources(
    worktreeId: number,
    options: { readonly deadlineMs: number },
  ): Promise<RetiredWorktreeCleanupOutcome>;
  verifyCloudWorktreeSandbox(
    worktreeId: number,
    options: { readonly wake: false; readonly signal: AbortSignal },
  ): Promise<CloudWorktreeVerification>;
}

export interface CloudWorktreeReconcilePorts {
  readonly selectPage: (
    query: CloudWorktreeReconcilePageQuery,
  ) => Promise<readonly CloudWorktreeReconcileCandidate[]>;
  readonly touch: (stamp: CloudWorktreeReconcileStamp) => Promise<void>;
  readonly jobs: CloudWorktreeReconcileJobs;
  readonly cleanRefs: (input: {
    readonly worktreeExternalId: string;
    readonly deadlineMs: number;
  }) => Promise<void>;
  readonly renameBranches: (
    worktreeId: number,
    options: { readonly deadlineMs: number },
  ) => Promise<{ readonly kind: string }>;
  readonly refreshPullRequests: (
    worktreeId: number,
    options: { readonly deadlineMs: number },
  ) => Promise<{ readonly kind: string; readonly code?: string }>;
  readonly now: () => Date;
}

export interface CloudWorktreeReconcileBudget {
  readonly limit: number;
  readonly perAccountLimit: number;
  readonly pageSize: number;
}

const DEFAULT_BUDGETS: Readonly<
  Record<CloudWorktreeReconcileStep, CloudWorktreeReconcileBudget>
> = {
  cleanup: { limit: 25, perAccountLimit: 5, pageSize: 50 },
  refs: { limit: 10, perAccountLimit: 3, pageSize: 25 },
  renames: { limit: 10, perAccountLimit: 3, pageSize: 25 },
  jobs: { limit: 20, perAccountLimit: 3, pageSize: 50 },
  pulls: { limit: 20, perAccountLimit: 3, pageSize: 50 },
  loss: { limit: 50, perAccountLimit: 10, pageSize: 100 },
};

export interface CloudWorktreeReconcileOptions {
  readonly deadlineMs: number;
  readonly budgets?: Partial<
    Record<
      Exclude<CloudWorktreeReconcileStep, 'loss'>,
      Partial<CloudWorktreeReconcileBudget>
    >
  >;
}

export interface CloudWorktreeStepResult {
  readonly attempted: number;
  readonly failed: number;
  readonly hasMore: boolean;
  readonly failedSelection: boolean;
}

export interface CloudWorktreeReconcileResult {
  readonly cleanup: CloudWorktreeStepResult;
  readonly refs: CloudWorktreeStepResult;
  readonly renames: CloudWorktreeStepResult;
  readonly jobs: CloudWorktreeStepResult;
  readonly pulls: CloudWorktreeStepResult;
}

export interface CloudWorktreeLossSweepResult extends CloudWorktreeStepResult {
  readonly lost: number;
  readonly verified: number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function jobBackoffAfter(
  job: CloudWorktreeJobKind,
  failures: number,
  now: Date,
  code: string,
  resetsAt?: Date,
): CloudWorktreeJobBackoff {
  const exponent = Math.min(Math.max(failures - 1, 0), 16);
  const wait = Math.min(
    JOB_BACKOFF_BASE_MS * 2 ** exponent,
    JOB_BACKOFF_MAX_MS,
  );
  const until = new Date(now.getTime() + wait);
  return {
    job,
    failures,
    until: resetsAt && resetsAt < until ? resetsAt : until,
    code,
  };
}

interface StepRun {
  readonly step: CloudWorktreeReconcileStep;
  readonly ports: CloudWorktreeReconcilePorts;
  readonly budget: CloudWorktreeReconcileBudget;
  readonly deadlineMs: number;
  readonly attempt: (
    candidate: CloudWorktreeReconcileCandidate,
    deadlineMs: number,
  ) => Promise<CloudWorktreeReconcileOutcome>;
}

interface StepState {
  readonly passStart: Date;
  readonly perAccount: Map<number, number>;
  readonly seen: Set<number>;
  after: CloudWorktreeReconcileKeyset | null;
  attempted: number;
  failed: number;
  hasMore: boolean;
}

function stepResult(
  state: StepState,
  hasMore: boolean,
  failedSelection = false,
): CloudWorktreeStepResult {
  return {
    attempted: state.attempted,
    failed: state.failed,
    hasMore,
    failedSelection,
  };
}

async function nextPage(
  run: StepRun,
  state: StepState,
): Promise<readonly CloudWorktreeReconcileCandidate[] | null> {
  try {
    return await run.ports.selectPage({
      step: run.step,
      passStart: state.passStart,
      now: run.ports.now(),
      after: state.after,
      take: run.budget.pageSize,
    });
  } catch (error) {
    log.error('cloud worktree sweep selection failed', {
      step: run.step,
      error: errorMessage(error),
    });
    return null;
  }
}

function admit(
  run: StepRun,
  state: StepState,
  candidate: CloudWorktreeReconcileCandidate,
): 'attempt' | 'skip' | 'stop' {
  if (state.seen.has(candidate.id)) return 'skip';
  if (
    (state.perAccount.get(candidate.accountId) ?? 0) >=
    run.budget.perAccountLimit
  ) {
    state.hasMore = true;
    return 'skip';
  }
  return state.attempted >= run.budget.limit ||
    run.ports.now().getTime() >= run.deadlineMs
    ? 'stop'
    : 'attempt';
}

function settleOutcome(
  run: StepRun,
  candidate: CloudWorktreeReconcileCandidate,
  outcome: CloudWorktreeReconcileOutcome,
): CloudWorktreeJobBackoff | null | undefined {
  const job = outcome.job ?? candidate.job;
  const context = {
    step: run.step,
    job,
    worktreeId: candidate.id,
    outcome,
  };
  if (run.step !== 'jobs' || job === null) {
    log.info('cloud worktree sweep advanced a worktree', context);
    return undefined;
  }
  if (outcome.retryable === false) {
    const backoff = jobBackoffAfter(
      job,
      job === candidate.job ? candidate.backoffFailures + 1 : 1,
      run.ports.now(),
      outcome.code ?? outcome.kind,
      outcome.resetsAt,
    );
    log.warn('cloud worktree sweep backs off a job it cannot advance', {
      ...context,
      failures: backoff.failures,
      until: backoff.until.toISOString(),
    });
    return backoff;
  }
  log.info('cloud worktree sweep advanced a worktree', context);
  return null;
}

async function attemptOne(
  run: StepRun,
  state: StepState,
  candidate: CloudWorktreeReconcileCandidate,
): Promise<void> {
  state.perAccount.set(
    candidate.accountId,
    (state.perAccount.get(candidate.accountId) ?? 0) + 1,
  );
  state.seen.add(candidate.id);
  state.attempted += 1;
  const deadline = Math.floor(
    Math.min(run.deadlineMs, run.ports.now().getTime() + JOB_ITEM_BUDGET_MS),
  );
  let backoff: CloudWorktreeJobBackoff | null | undefined;
  let attempted = candidate;
  try {
    const outcome = await run.attempt(candidate, deadline);
    if (
      outcome.retryToken !== undefined &&
      outcome.retryToken !== candidate.retryToken
    ) {
      attempted = {
        ...candidate,
        retryToken: outcome.retryToken,
        backoffFailures: 0,
      };
    }
    backoff = settleOutcome(run, attempted, outcome);
  } catch (error) {
    state.failed += 1;
    log.error('cloud worktree sweep could not advance a worktree', {
      step: run.step,
      job: candidate.job,
      worktreeId: candidate.id,
      error: errorMessage(error),
    });
  }
  await stamp(run, attempted, state.passStart, backoff);
}

async function stamp(
  run: StepRun,
  candidate: CloudWorktreeReconcileCandidate,
  passStart: Date,
  backoff: CloudWorktreeJobBackoff | null | undefined,
): Promise<void> {
  const { id: worktreeId, retryToken } = candidate;
  try {
    await run.ports.touch({
      step: run.step,
      worktreeId,
      ...(run.step === 'jobs' && { retryToken }),
      at: new Date(
        Math.max(run.ports.now().getTime(), passStart.getTime() + 1),
      ),
      ...(backoff === undefined || run.step !== 'jobs' ? {} : { backoff }),
    });
  } catch (error) {
    log.warn('cloud worktree sweep could not stamp a worktree', {
      step: run.step,
      worktreeId,
      error: errorMessage(error),
    });
  }
}

async function runPage(
  run: StepRun,
  state: StepState,
  page: readonly CloudWorktreeReconcileCandidate[],
): Promise<boolean> {
  for (const candidate of page) {
    state.after = { stamp: candidate.stamp, id: candidate.id };
    const decision = admit(run, state, candidate);
    if (decision === 'stop') return true;
    if (decision === 'attempt') await attemptOne(run, state, candidate);
  }
  return false;
}

async function runStep(run: StepRun): Promise<CloudWorktreeStepResult> {
  const state: StepState = {
    passStart: run.ports.now(),
    perAccount: new Map(),
    seen: new Set(),
    after: null,
    attempted: 0,
    failed: 0,
    hasMore: false,
  };
  for (;;) {
    if (run.ports.now().getTime() >= run.deadlineMs) {
      return stepResult(state, true);
    }
    const page = await nextPage(run, state);
    if (page === null) return stepResult(state, true, true);
    if (await runPage(run, state, page)) return stepResult(state, true);
    if (page.length < run.budget.pageSize) {
      return stepResult(state, state.hasMore);
    }
  }
}

function budgetOf(
  step: CloudWorktreeReconcileStep,
  overrides: Partial<CloudWorktreeReconcileBudget> | undefined,
): CloudWorktreeReconcileBudget {
  return { ...DEFAULT_BUDGETS[step], ...overrides };
}

function createOutcome(
  outcome: CloudWorktreeSweptCreateOutcome,
): CloudWorktreeReconcileOutcome {
  switch (outcome.kind) {
    case 'failed':
      return { kind: outcome.kind, code: outcome.code, retryable: false };
    case 'blocked':
      return {
        kind: outcome.kind,
        job: outcome.job,
        retryToken: outcome.retryToken,
        code: outcome.reason,
        resetsAt: outcome.resetsAt,
        retryable: false,
      };
    case 'skipped':
      return { kind: outcome.kind, code: outcome.reason };
    case 'completed':
    case 'pending':
      return { kind: outcome.kind };
  }
}

async function advanceJob(
  jobs: CloudWorktreeReconcileJobs,
  candidate: CloudWorktreeReconcileCandidate,
  deadlineMs: number,
): Promise<CloudWorktreeReconcileOutcome> {
  switch (candidate.job) {
    case 'provisioning':
    case 'first-chat':
      return createOutcome(
        await jobs.resumeCloudWorktreeProvisioning(candidate.id, {
          deadlineMs,
        }),
      );
    case 'archive':
      return {
        kind: (
          await jobs.resumeCloudWorktreeArchive(candidate.id, { deadlineMs })
        ).kind,
      };
    case 'recovery':
      return {
        kind: (
          await jobs.resumeCloudWorktreeRecovery(candidate.id, { deadlineMs })
        ).kind,
      };
    case null:
      throw new Error('A worktree job row names no job.');
  }
}

export async function runCloudWorktreeReconciliation(
  ports: CloudWorktreeReconcilePorts,
  options: CloudWorktreeReconcileOptions,
): Promise<CloudWorktreeReconcileResult> {
  const share = (divisor: number): number => {
    const now = ports.now().getTime();
    return Math.floor(
      Math.min(
        options.deadlineMs,
        now + Math.max(0, options.deadlineMs - now) / divisor,
      ),
    );
  };
  const cleanup = await runStep({
    step: 'cleanup',
    ports,
    budget: budgetOf('cleanup', options.budgets?.cleanup),
    deadlineMs: share(4),
    attempt: async (candidate, deadlineMs) => {
      const outcome = await ports.jobs.cleanupRetiredCloudWorktreeResources(
        candidate.id,
        { deadlineMs },
      );
      return { kind: `deleted ${outcome.deleted}, failed ${outcome.failed}` };
    },
  });
  const refs = await runStep({
    step: 'refs',
    ports,
    budget: budgetOf('refs', options.budgets?.refs),
    deadlineMs: share(3),
    attempt: async (candidate, deadlineMs) => {
      await ports.cleanRefs({
        worktreeExternalId: candidate.externalId,
        deadlineMs,
      });
      return { kind: 'refs' };
    },
  });
  const renames = await runStep({
    step: 'renames',
    ports,
    budget: budgetOf('renames', options.budgets?.renames),
    deadlineMs: share(4),
    attempt: async (candidate, deadlineMs) => ({
      kind: (await ports.renameBranches(candidate.id, { deadlineMs })).kind,
    }),
  });
  const jobs = await runStep({
    step: 'jobs',
    ports,
    budget: budgetOf('jobs', options.budgets?.jobs),
    deadlineMs: options.deadlineMs,
    attempt: (candidate, deadlineMs) =>
      advanceJob(ports.jobs, candidate, deadlineMs),
  });
  const pulls = await runStep({
    step: 'pulls',
    ports,
    budget: budgetOf('pulls', options.budgets?.pulls),
    deadlineMs: options.deadlineMs,
    attempt: (candidate, deadlineMs) =>
      ports.refreshPullRequests(candidate.id, { deadlineMs }),
  });
  return { cleanup, refs, renames, jobs, pulls };
}

export async function runWorktreeSandboxLossSweep(
  ports: CloudWorktreeReconcilePorts,
  options: {
    readonly deadlineMs: number;
    readonly budget?: Partial<CloudWorktreeReconcileBudget>;
  },
): Promise<CloudWorktreeLossSweepResult> {
  let lost = 0;
  let verified = 0;
  const result = await runStep({
    step: 'loss',
    ports,
    budget: budgetOf('loss', options.budget),
    deadlineMs: options.deadlineMs,
    attempt: async (candidate, deadlineMs) => {
      const verification = await ports.jobs.verifyCloudWorktreeSandbox(
        candidate.id,
        {
          wake: false,
          signal: AbortSignal.timeout(
            Math.max(1, Math.floor(deadlineMs - ports.now().getTime())),
          ),
        },
      );
      if (verification.kind === 'lost') lost += 1;
      if (verification.kind === 'verified') verified += 1;
      return { kind: verification.kind };
    },
  });
  return { ...result, lost, verified };
}

const WORKTREE_JOBS_BUDGET_MS = 120_000;
const WORKTREE_LOSS_SWEEP_BUDGET_MS = 45_000;

export interface CloudWorktreeCronPhaseResult {
  readonly worktreeJobs: CloudWorktreeReconcileResult | null;
  readonly worktreeLossSweep: CloudWorktreeLossSweepResult | null;
  readonly worktreeReconcileFailed: boolean;
}

export interface CloudWorktreeCronPhaseSteps {
  readonly reconcileJobs: (options: {
    readonly deadlineMs: number;
  }) => Promise<CloudWorktreeReconcileResult>;
  readonly sweepLoss: (options: {
    readonly deadlineMs: number;
  }) => Promise<CloudWorktreeLossSweepResult>;
}

export async function runCloudWorktreeCronPhase(
  steps: CloudWorktreeCronPhaseSteps,
  routeDeadlineMs: number,
): Promise<CloudWorktreeCronPhaseResult> {
  let worktreeReconcileFailed = false;
  let worktreeJobs: CloudWorktreeReconcileResult | null = null;
  try {
    worktreeJobs = await steps.reconcileJobs({
      deadlineMs: Math.min(
        Date.now() + WORKTREE_JOBS_BUDGET_MS,
        routeDeadlineMs - WORKTREE_LOSS_SWEEP_BUDGET_MS,
      ),
    });
    worktreeReconcileFailed = [
      worktreeJobs.cleanup,
      worktreeJobs.refs,
      worktreeJobs.renames,
      worktreeJobs.jobs,
      worktreeJobs.pulls,
    ].some((step) => step.failedSelection);
  } catch (error) {
    worktreeReconcileFailed = true;
    log.error('cloud worktree reconciliation failed', {
      error: errorMessage(error),
    });
  }
  let worktreeLossSweep: CloudWorktreeLossSweepResult | null = null;
  try {
    worktreeLossSweep = await steps.sweepLoss({
      deadlineMs: Math.min(
        Date.now() + WORKTREE_LOSS_SWEEP_BUDGET_MS,
        routeDeadlineMs,
      ),
    });
    worktreeReconcileFailed ||= worktreeLossSweep.failedSelection;
  } catch (error) {
    worktreeReconcileFailed = true;
    log.error('cloud worktree loss sweep failed', {
      error: errorMessage(error),
    });
  }
  return { worktreeJobs, worktreeLossSweep, worktreeReconcileFailed };
}

function leaseFree(now: Date): Prisma.Sql {
  return Prisma.sql`(w.job_lease_token IS NULL OR w.job_lease_expires_at IS NULL OR w.job_lease_expires_at <= ${now})`;
}

function waitsForUser(
  column: 'archive_progress' | 'recovery_progress',
): Prisma.Sql {
  const progress = Prisma.raw(`w.${column}`);
  return Prisma.sql`((${progress} -> 'block') IS NOT NULL AND (${progress} -> 'cancelRequested') IS NULL AND (${progress} -> 'pendingIntent') IS NULL)`;
}

const FIRST_CHAT_SETTLED = Prisma.sql`EXISTS (
  SELECT 1 FROM cloud_chats c
  WHERE c.external_id = w.root_chat_external_id AND c.cloud_worktree_id = w.id
    AND (c.archived_at IS NOT NULL OR c.purged_at IS NOT NULL
      OR c.provisioning_state = 'FAILED'
      OR (c.provisioning_state = 'READY'
        AND COALESCE(w.first_message ->> 'status', '') NOT IN ('held', 'sending'))))`;

const JOB_KIND = Prisma.sql`CASE
  WHEN w.recovery_progress IS NOT NULL THEN 'recovery'
  WHEN w.state = 'ARCHIVING' THEN 'archive'
  WHEN w.state = 'CREATING' THEN 'provisioning'
  ELSE 'first-chat' END`;

const SWEEP = Prisma.sql`(CASE WHEN jsonb_typeof(w.provisioning_progress -> 'sweep') = 'object'
  THEN w.provisioning_progress -> 'sweep' END)`;

const JOBS_BACKOFF = Prisma.sql`(CASE WHEN jsonb_typeof(${SWEEP} -> 'jobsBackoff') = 'object'
  THEN ${SWEEP} -> 'jobsBackoff' END)`;

function jobBackedOff(now: Date): Prisma.Sql {
  return Prisma.sql`(COALESCE(${JOBS_BACKOFF} ->> 'job', '') = (${JOB_KIND})
    AND (COALESCE(${JOBS_BACKOFF} ->> 'until', '') COLLATE "C") > ${now.toISOString()})`;
}

const JOB_BACKOFF_FAILURES = Prisma.sql`CASE
  WHEN COALESCE(${JOBS_BACKOFF} ->> 'job', '') = (${JOB_KIND})
    AND jsonb_typeof(${JOBS_BACKOFF} -> 'failures') = 'number'
  THEN LEAST((${JOBS_BACKOFF} ->> 'failures')::numeric, 1000)::int
  ELSE 0 END`;

function jobFree(now: Date): Prisma.Sql {
  return Prisma.sql`w.purged_at IS NULL AND w.archived_at IS NULL
    AND p.purged_at IS NULL AND ${leaseFree(now)} AND NOT ${jobBackedOff(now)}`;
}

const RECOVERY_JOB = Prisma.sql`(w.recovery_progress IS NOT NULL
  AND NOT ${waitsForUser('recovery_progress')})`;

export async function selectDueCloudWorktreeRecoveries(
  now: Date,
  take: number,
): Promise<number[]> {
  const rows = await prisma.$queryRaw<{ id: number }[]>`
    SELECT w.id FROM cloud_worktrees w
    JOIN cloud_workspaces p ON p.id = w.cloud_workspace_id
    WHERE ${jobFree(now)} AND ${RECOVERY_JOB}
      AND (COALESCE(w.recovery_progress ->> 'nextAttemptAt', '') COLLATE "C") <= ${now.toISOString()}
    ORDER BY w.updated_at ASC, w.id ASC
    LIMIT ${take}`;
  return rows.map(({ id }) => id);
}

function stampOf(step: CloudWorktreeReconcileStep): Prisma.Sql {
  return Prisma.sql`(COALESCE(${SWEEP} ->> ${step}::text, '') COLLATE "C")`;
}

function stepQuery(
  step: CloudWorktreeReconcileStep,
  now: Date,
): {
  readonly predicate: Prisma.Sql;
  readonly job: Prisma.Sql;
  readonly backoffFailures?: Prisma.Sql;
} {
  switch (step) {
    case 'jobs':
      return {
        job: JOB_KIND,
        backoffFailures: JOB_BACKOFF_FAILURES,
        predicate: Prisma.sql`${jobFree(now)}
          AND (
            w.state = 'CREATING'
            OR (w.state = 'ARCHIVING' AND NOT ${waitsForUser('archive_progress')})
            OR ${RECOVERY_JOB}
            OR (w.state = 'READY' AND w.recovery_progress IS NULL
              AND w.sandbox_recovery_needed_at IS NULL AND NOT ${FIRST_CHAT_SETTLED})
          )`,
      };
    case 'cleanup':
      return {
        job: Prisma.sql`NULL`,
        predicate: Prisma.sql`w.purged_at IS NULL AND w.core_purged_at IS NULL
          AND p.purged_at IS NULL
          AND (cardinality(w.retired_core_sandbox_ids) > 0
            OR cardinality(w.retired_core_session_ids) > 0
            OR (w.archived_at IS NOT NULL AND w.state <> 'ARCHIVED'
              AND (w.core_sandbox_id IS NOT NULL
                OR cardinality(w.core_provisioning_claims) > 0)))`,
      };
    case 'refs':
      return {
        job: Prisma.sql`NULL`,
        predicate: Prisma.sql`w.purged_at IS NOT NULL AND w.core_purged_at IS NOT NULL
          AND ((w.core_purge_next_attempt_at IS NOT NULL
            AND w.core_purge_next_attempt_at <= ${now})
            OR (w.core_purge_next_attempt_at IS NULL AND EXISTS (SELECT 1 FROM cloud_worktree_repositories cr
              WHERE cr.cloud_worktree_id = w.id
                AND cr.checkpoint_ref_cleanup ->> 'scope' IS DISTINCT FROM 'checkpoint-namespace'
                AND jsonb_path_exists(cr.checkpoint_ref_cleanup,
                  '$.refs.* ? (@.status == "deleted" || @.status == "absent")'))))
          AND (w.core_purge_lease_expires_at IS NULL OR w.core_purge_lease_expires_at <= ${now})`,
      };
    case 'renames':
      return {
        job: Prisma.sql`NULL`,
        predicate: Prisma.sql`w.purged_at IS NULL AND w.archived_at IS NULL
          AND p.purged_at IS NULL AND p.archived_at IS NULL
          AND w.state = 'READY' AND w.recovery_progress IS NULL
          AND w.sandbox_recovery_needed_at IS NULL AND ${leaseFree(now)}
          AND EXISTS (SELECT 1 FROM cloud_worktree_repositories r
            WHERE r.cloud_worktree_id = w.id
              AND r.pending_branch_rename IS NOT NULL
              AND r.pending_branch_rename ->> 'kind' IS DISTINCT FROM 'cancelled'
              AND (COALESCE(r.pending_branch_rename ->> 'nextAttemptAt', '') COLLATE "C") <= ${now.toISOString()})`,
      };
    case 'pulls':
      return {
        job: Prisma.sql`NULL`,
        predicate: Prisma.sql`w.purged_at IS NULL AND w.archived_at IS NULL
          AND p.purged_at IS NULL AND p.archived_at IS NULL
          AND w.state = 'READY' AND w.recovery_progress IS NULL
          AND w.sandbox_recovery_needed_at IS NULL
          AND w.git_core_session_id IS NOT NULL AND ${leaseFree(now)}
          AND NOT EXISTS (SELECT 1 FROM cloud_worktree_repositories r
            WHERE r.cloud_worktree_id = w.id
              AND (r.checkout_state <> 'READY' OR r.core_repo_id IS NULL))
          AND EXISTS (SELECT 1 FROM cloud_worktree_repositories r
            WHERE r.cloud_worktree_id = w.id
              AND (r.last_pull_request ->> 'state' IN ('open', 'draft')
                -- Its hooks haven't seen it end yet, though a person's
                -- refresh recorded the end (CAN-6882).
                OR r.pull_request_hook_state -> 'pull' ->> 'state' IN ('open', 'draft')))`,
      };
    case 'loss':
      return {
        job: Prisma.sql`NULL`,
        predicate: Prisma.sql`w.purged_at IS NULL AND w.archived_at IS NULL
          AND p.purged_at IS NULL AND p.archived_at IS NULL
          AND w.state IN ('READY', 'ARCHIVED') AND w.core_sandbox_id IS NOT NULL
          AND w.sandbox_recovery_needed_at IS NULL AND w.recovery_progress IS NULL
          AND ${leaseFree(now)}`,
      };
  }
}

interface SelectedRow {
  readonly id: number;
  readonly retryToken: string | null;
  readonly externalId: string;
  readonly accountId: number;
  readonly stamp: string;
  readonly job: string | null;
  readonly backoffFailures: number;
}

const JOB_KINDS: readonly CloudWorktreeJobKind[] = [
  'provisioning',
  'first-chat',
  'archive',
  'recovery',
];

function jobKind(value: string | null): CloudWorktreeJobKind | null {
  return JOB_KINDS.find((kind) => kind === value) ?? null;
}

async function selectPage(
  query: CloudWorktreeReconcilePageQuery,
): Promise<readonly CloudWorktreeReconcileCandidate[]> {
  const {
    predicate,
    job,
    backoffFailures = Prisma.sql`0`,
  } = stepQuery(query.step, query.now);
  const stamp = stampOf(query.step);
  const after =
    query.after === null
      ? Prisma.empty
      : Prisma.sql`AND (${stamp} > ${query.after.stamp}
          OR (${stamp} = ${query.after.stamp} AND w.id > ${query.after.id}))`;
  const rows = await prisma.$queryRaw<SelectedRow[]>`
    SELECT w.id, w.external_id::text AS "externalId", p.account_id AS "accountId",
      w.provisioning_progress #>> '{sweep,retryToken}' AS "retryToken",
      ${stamp} AS stamp, ${job} AS job, ${backoffFailures} AS "backoffFailures"
    FROM cloud_worktrees w JOIN cloud_workspaces p ON p.id = w.cloud_workspace_id
    WHERE ${predicate} AND ${stamp} <= ${query.passStart.toISOString()} ${after}
    ORDER BY ${stamp} ASC, w.id ASC
    LIMIT ${query.take}`;
  return rows.map((row) => ({
    id: row.id,
    externalId: row.externalId,
    accountId: row.accountId,
    stamp: row.stamp,
    job: jobKind(row.job),
    retryToken: row.retryToken,
    backoffFailures: row.backoffFailures,
  }));
}

function backoffChange(
  backoff: CloudWorktreeJobBackoff | null | undefined,
): Prisma.Sql {
  if (backoff === undefined) return Prisma.empty;
  if (backoff === null) return Prisma.sql`- 'jobsBackoff'`;
  return Prisma.sql`|| jsonb_build_object('jobsBackoff', jsonb_build_object(
      'job', ${backoff.job}::text,
      'failures', ${backoff.failures}::int,
      'until', ${backoff.until.toISOString()}::text,
      'code', ${backoff.code}::text))`;
}

function updateSweep(change: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`jsonb_set(
    CASE WHEN jsonb_typeof(provisioning_progress) = 'object'
      THEN provisioning_progress ELSE '{}'::jsonb END,
    '{sweep}',
    (CASE WHEN jsonb_typeof(provisioning_progress -> 'sweep') = 'object'
      THEN provisioning_progress -> 'sweep' ELSE '{}'::jsonb END) ${change})`;
}

async function touch(input: CloudWorktreeReconcileStamp): Promise<void> {
  const jobs = input.step === 'jobs';
  const change = Prisma.sql`${jobs ? backoffChange(input.backoff) : Prisma.empty}
    || jsonb_build_object(${input.step}::text, ${input.at.toISOString()}::text)`;
  await prisma.$executeRaw`
    UPDATE cloud_worktrees AS w SET provisioning_progress = ${updateSweep(change)}
    WHERE id = ${input.worktreeId}
    ${jobs && input.backoff ? Prisma.sql`AND ${leaseFree(new Date())}` : Prisma.empty}
    ${jobs ? Prisma.sql`AND (provisioning_progress #>> '{sweep,retryToken}') IS NOT DISTINCT FROM ${input.retryToken ?? null}::text` : Prisma.empty}`;
}

export async function clearCloudWorktreeJobBackoff(
  tx: Prisma.TransactionClient,
  worktreeId: number,
): Promise<string> {
  const retryToken = randomUUID();
  const change = Prisma.sql`- 'jobsBackoff' || jsonb_build_object('retryToken', ${retryToken}::text)`;
  await tx.$executeRaw`
    UPDATE cloud_worktrees SET provisioning_progress = ${updateSweep(change)}
    WHERE id = ${worktreeId}`;
  return retryToken;
}

export const cloudWorktreeReconcileStore: Pick<
  CloudWorktreeReconcilePorts,
  'selectPage' | 'touch'
> = { selectPage, touch };
