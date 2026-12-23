// ---------------------------------------------------------------------------
// The cloud sweep's worktree reconciliation (REG-3022 C5). Server-only.
//
// The usage-sync cron (`run-cloud-usage-sync`) advances what no browser is
// left to advance, after its billing phases:
//
// 1. `runCloudWorktreeReconciliation`, in five steps, each through the entry
//    point its own job already has, so every resumed call replays the key the
//    job persisted before it and every acknowledgement is fenced by the job's
//    lease (or, for a rename, its execution claim):
//    - `cleanup`: the retired sandboxes and sessions of a live worktree are
//      deleted behind a mark taken under the worktree lock (R69,
//      `cloud-worktree-retired-cleanup.ts`), within the item's deadline;
//      a cancelled unfinished setup instead rediscovers its claimed
//      sandboxes and retries stopping them behind its retained lifecycle;
//    - `refs`: a purged worktree whose checkpoint refs are still due after
//      its Core purge is handed to the purge's own pass (C4), which owns the
//      ref journal;
//    - `renames`: a READY worktree's automatic branch rename still pending
//      after its first turn (C8, `cloud-worktree-branch-rename.ts`), for a
//      browser that never consumed the turn's end; never waking;
//    - `jobs`: a CREATING worktree's provisioning and a READY one's
//      unfinished first chat (with the defaults its create saved, and New
//      Task's first message while it is still held), an
//      archive, and a rebuild. A choice waiting for the user (an archive's or
//      a rebuild's block) is never selected, so nothing is ever discarded or
//      chosen on the user's behalf; a block with a cancel requested, or an
//      operation still settling, is;
//    - `pulls`: a READY worktree with an open or draft pull request recorded
//      has it refreshed (REG-3026), so the card stays fresh with no browser
//      open; never waking, and only with the time the jobs leave.
// 2. `runWorktreeSandboxLossSweep`: a live worktree's sandbox is verified
//    without waking it (`wake: false`), its Core reads bounded by the item's
//    deadline. Core's sticky loss sets the recovery marker; a moved provider
//    generation, a stopped sandbox or a transient Core failure does not.
//
// Fairness: every step keeps its own rotation stamp on the row
// (`provisioning_progress.sweep.<step>`, an ISO time), selects its due rows
// by a keyset over that stamp and the id, oldest first, and stamps every row
// it attempts, so the row goes behind every row that step did not reach and
// the step's next pass starts with those. No other write moves a step's
// order: not another step's stamp (a row due in two steps keeps its place in
// each), not a job's own writes. Each account gets a bounded number of
// attempts per step per pass; each step a bounded number of attempts and a
// share of the time left, the jobs step last with all that remains.
//
// A job whose outcome a retry cannot change (a first chat its saved defaults
// cannot create, unreadable stored state) is backed off on a durable,
// bounded exponential schedule (`sweep.jobsBackoff`) and logged once per
// window as a warning, with its code. The backoff names its job kind: a later
// job of another kind on the row ignores (and its stamp clears) it. Only the
// `jobs` step reads or writes it, and a user's own retry or replay that
// advances the job lifts it. A failure the sweep cannot classify is an error,
// every pass.
//
// Deadline: nothing starts once the step's deadline (never later than the
// route's) has passed, and each item gets at most `JOB_ITEM_BUDGET_MS` of
// what is left; the cleanup's and the verification's Core calls are aborted
// at the item's deadline. Every per-item failure is logged and counted; a
// step whose selection fails is reported; neither entry point throws.
//
// Timestamps: the lease and next-attempt comparisons bind `Date` parameters
// against `TIMESTAMP(3)` columns exactly as the trash sweep's claim query
// does; the rotation stamps and the backoff are ISO strings compared as
// bytes (`COLLATE "C"`).
// ---------------------------------------------------------------------------

import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/prisma';
import { loggerFor } from '@/lib/logger';
import { Prisma } from '../../../generated/client';
import type { RetiredWorktreeCleanupOutcome } from './cloud-worktree-retired-cleanup';
import type { CloudWorktreeVerification } from './cloud-worktree-verification';

const log = loggerFor('cloud-worktree-reconcile');

/** The longest one item runs inside a pass (a user request's budget). */
export const JOB_ITEM_BUDGET_MS = 20_000;

/** A job a retry cannot advance waits this long, doubling, up to a day. */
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

/** One due row as the selection answers it. */
export interface CloudWorktreeReconcileCandidate {
  readonly id: number;
  readonly retryToken?: string | null;
  readonly externalId: string;
  readonly accountId: number;
  /** The step's own rotation stamp (ISO), '' when never stamped. */
  readonly stamp: string;
  /** The job a `jobs` row is due for; null for the other steps. */
  readonly job: CloudWorktreeJobKind | null;
  /**
   * Consecutive backed-off attempts of the job it is due for now (`jobs`
   * only; a backoff another job kind left is not this job's), 0 when none.
   */
  readonly backoffFailures: number;
}

export interface CloudWorktreeReconcileKeyset {
  readonly stamp: string;
  readonly id: number;
}

export interface CloudWorktreeReconcilePageQuery {
  readonly step: CloudWorktreeReconcileStep;
  /** A row stamped after this was attempted this pass: skipped. */
  readonly passStart: Date;
  readonly now: Date;
  readonly after: CloudWorktreeReconcileKeyset | null;
  readonly take: number;
}

/**
 * A job's durable backoff: set after an outcome a retry cannot change, for
 * that job kind only (a later job of another kind on the row ignores it).
 */
export interface CloudWorktreeJobBackoff {
  readonly job: CloudWorktreeJobKind;
  readonly failures: number;
  readonly until: Date;
  /** The outcome's code or reason, kept for the operator. */
  readonly code: string;
}

export interface CloudWorktreeReconcileStamp {
  readonly step: CloudWorktreeReconcileStep;
  readonly retryToken?: string | null;
  readonly worktreeId: number;
  readonly at: Date;
  /**
   * Set a job backoff, clear it (null), or keep it (absent). Only the `jobs`
   * step's stamp may change it; any other step's is ignored.
   */
  readonly backoff?: CloudWorktreeJobBackoff | null;
}

/** What one attempt came to, as it is logged (and backed off). */
export interface CloudWorktreeReconcileOutcome {
  readonly kind: string;
  readonly retryToken?: string | null;
  readonly resetsAt?: Date;
  readonly job?: CloudWorktreeJobKind;
  /** A typed code or reason, when the entry point gave one. */
  readonly code?: string;
  /** A retry cannot change it: back the job off. */
  readonly retryable?: boolean;
}

/** A swept create's outcome, as `resumeCloudWorktreeProvisioning` answers. */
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

/** The entry points a pass reaches; the worktree service implements them. */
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
  /**
   * The sweep only ever asks for a verification that cannot wake, its Core
   * reads aborted at the item's deadline.
   */
  verifyCloudWorktreeSandbox(
    worktreeId: number,
    options: { readonly wake: false; readonly signal: AbortSignal },
  ): Promise<CloudWorktreeVerification>;
}

export interface CloudWorktreeReconcilePorts {
  /** One page of a step's due rows (`cloudWorktreeReconcileStore`). */
  readonly selectPage: (
    query: CloudWorktreeReconcilePageQuery,
  ) => Promise<readonly CloudWorktreeReconcileCandidate[]>;
  /** Stamps an attempted row in its step's rotation (and its job backoff). */
  readonly touch: (stamp: CloudWorktreeReconcileStamp) => Promise<void>;
  readonly jobs: CloudWorktreeReconcileJobs;
  /**
   * Advances a purged worktree's ref cleanup through the purge's own pass
   * (C4's journal; the trash sweep claims and fences it the same way).
   */
  readonly cleanRefs: (input: {
    readonly worktreeExternalId: string;
    readonly deadlineMs: number;
  }) => Promise<void>;
  /**
   * Advances a worktree's pending automatic branch renames (C8) through the
   * rename's own entry point, its backoff respected; never waking.
   */
  readonly renameBranches: (
    worktreeId: number,
    options: { readonly deadlineMs: number },
  ) => Promise<{ readonly kind: string }>;
  /**
   * Refreshes a worktree's recorded pull requests (REG-3026) through the
   * refresh's own entry point; never waking.
   */
  readonly refreshPullRequests: (
    worktreeId: number,
    options: { readonly deadlineMs: number },
  ) => Promise<{ readonly kind: string; readonly code?: string }>;
  readonly now: () => Date;
}

export interface CloudWorktreeReconcileBudget {
  /** Attempts per step per pass. */
  readonly limit: number;
  /** Attempts per account per step per pass. */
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
  // About 18 GitHub reads per account per pass.
  pulls: { limit: 20, perAccountLimit: 3, pageSize: 50 },
  loss: { limit: 50, perAccountLimit: 10, pageSize: 100 },
};

export interface CloudWorktreeReconcileOptions {
  /** Epoch ms; never later than the route's own deadline. */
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
  /** Attempts that threw (each logged). */
  readonly failed: number;
  /** Due rows may be left for the next pass (deadline, limit, account budget). */
  readonly hasMore: boolean;
  /** The step's selection failed; nothing more of it ran. */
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
  /** Sandboxes whose loss this pass confirmed (the marker is set). */
  readonly lost: number;
  readonly verified: number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The backoff after the n-th consecutive outcome a retry cannot change. */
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

// ---------------------------------------------------------------------------
// One step
// ---------------------------------------------------------------------------

interface StepRun {
  readonly step: CloudWorktreeReconcileStep;
  readonly ports: CloudWorktreeReconcilePorts;
  readonly budget: CloudWorktreeReconcileBudget;
  /** Epoch ms after which nothing starts. */
  readonly deadlineMs: number;
  /** Attempts one row within its own deadline. */
  readonly attempt: (
    candidate: CloudWorktreeReconcileCandidate,
    deadlineMs: number,
  ) => Promise<CloudWorktreeReconcileOutcome>;
}

/** A step's progress through its pass. */
interface StepState {
  readonly passStart: Date;
  readonly perAccount: Map<number, number>;
  /**
   * Rows this pass attempted: their stamp moved them behind the keyset, and
   * a stamp within the pass's first millisecond must not bring one back.
   */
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

/** The next page after the keyset; null when the selection failed (logged). */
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

/** Whether a selected row is attempted now, left for later, or ends the step. */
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
    // Left unstamped: it keeps its place for the account's next turn.
    state.hasMore = true;
    return 'skip';
  }
  return state.attempted >= run.budget.limit ||
    run.ports.now().getTime() >= run.deadlineMs
    ? 'stop'
    : 'attempt';
}

/**
 * Logs an attempt's outcome and decides its job backoff, in the `jobs` step
 * only (every other step keeps it as it is): a new one (longer) for an
 * outcome a retry cannot change, logged as a warning once per window; else
 * cleared (the job advanced, or the backoff was another job kind's).
 */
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

/** One attempt, its failure logged and counted, then the rotation stamp. */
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
  // Whole milliseconds: Node's timers refuse a fractional delay.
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

/**
 * The step's rotation stamp, always after the pass started (so the pass's
 * own selection never reads the row again), with the job's backoff change.
 * Best effort: a failure only costs the rotation.
 */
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

/** Attempts a page's admitted rows; true when the step must stop. */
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

/**
 * Pages through a step's due rows and attempts each within the budgets and
 * the deadline. Never throws: an attempt's failure is logged and counted, a
 * failed selection ends the step.
 */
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

/**
 * A swept create's outcome: a typed failure or block is something no retry
 * of the sweep changes (only the user's action or a change of the project
 * does), so the job backs off.
 */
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

/** The job a selected row is due for, through the job's own entry point. */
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

/**
 * The cron's reconciliation pass: retired-resource cleanup, then refs still
 * due after a Core purge, then pending branch renames, then the jobs, then
 * open pull requests. Each cheap step gets a share of the time left (a
 * quarter, then a third, then a quarter), the jobs all that remains, and the
 * pull requests only what the jobs leave. Never throws.
 */
export async function runCloudWorktreeReconciliation(
  ports: CloudWorktreeReconcilePorts,
  options: CloudWorktreeReconcileOptions,
): Promise<CloudWorktreeReconcileResult> {
  // Whole milliseconds: a step's share feeds every item's timers.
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

/**
 * The cron's loss sweep: every live worktree's sandbox verified without
 * waking it, each verification's Core reads aborted at its deadline. Never
 * throws.
 */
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

// ---------------------------------------------------------------------------
// The cron's worktree phase
// ---------------------------------------------------------------------------

/** The worktree jobs' share of the cron: never more, never into the reserve. */
const WORKTREE_JOBS_BUDGET_MS = 120_000;
/** The loss sweep's own reserve at the end of the cron route's budget. */
const WORKTREE_LOSS_SWEEP_BUDGET_MS = 45_000;

/** What the usage-sync cron reports for its worktree phase. */
export interface CloudWorktreeCronPhaseResult {
  readonly worktreeJobs: CloudWorktreeReconcileResult | null;
  readonly worktreeLossSweep: CloudWorktreeLossSweepResult | null;
  /** A step threw or its selection failed (per-item failures are only logged). */
  readonly worktreeReconcileFailed: boolean;
}

/** The phase's two steps, each run until the deadline it is given. */
export interface CloudWorktreeCronPhaseSteps {
  readonly reconcileJobs: (options: {
    readonly deadlineMs: number;
  }) => Promise<CloudWorktreeReconcileResult>;
  readonly sweepLoss: (options: {
    readonly deadlineMs: number;
  }) => Promise<CloudWorktreeLossSweepResult>;
}

/**
 * The usage-sync cron's worktree phase (REG-3022 C5, FR-4), after its
 * billing phases: the jobs until their share or the loss sweep's reserve,
 * then the loss sweep until its reserve or the route's own deadline ends.
 * Each step is its own failure domain: one that throws is logged and
 * labelled, never thrown past the other.
 */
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

// ---------------------------------------------------------------------------
// The selection, in SQL
// ---------------------------------------------------------------------------

/** No other worker holds the worktree's job lease. */
function leaseFree(now: Date): Prisma.Sql {
  return Prisma.sql`(w.job_lease_token IS NULL OR w.job_lease_expires_at IS NULL OR w.job_lease_expires_at <= ${now})`;
}

/**
 * A job progress whose block waits for the user's choice: nothing for a
 * sweep to do until then. A requested cancel, or an intent still settling
 * (R58), is the sweep's to advance.
 */
function waitsForUser(
  column: 'archive_progress' | 'recovery_progress',
): Prisma.Sql {
  const progress = Prisma.raw(`w.${column}`);
  return Prisma.sql`((${progress} -> 'block') IS NOT NULL AND (${progress} -> 'cancelRequested') IS NULL AND (${progress} -> 'pendingIntent') IS NULL)`;
}

/**
 * A READY worktree's reserved first chat is settled: ended, or created with
 * New Task's first message no longer waiting to go in (REG-3094), so a
 * message no browser is left to see through is still delivered here.
 */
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

/** The row's sweep record (`provisioning_progress.sweep`), or null. */
const SWEEP = Prisma.sql`(CASE WHEN jsonb_typeof(w.provisioning_progress -> 'sweep') = 'object'
  THEN w.provisioning_progress -> 'sweep' END)`;

/** The job's backoff record, or null. */
const JOBS_BACKOFF = Prisma.sql`(CASE WHEN jsonb_typeof(${SWEEP} -> 'jobsBackoff') = 'object'
  THEN ${SWEEP} -> 'jobsBackoff' END)`;

/**
 * The backoff of the job kind the row is due for now (another kind's is not
 * this job's): its window has not passed.
 */
function jobBackedOff(now: Date): Prisma.Sql {
  return Prisma.sql`(COALESCE(${JOBS_BACKOFF} ->> 'job', '') = (${JOB_KIND})
    AND (COALESCE(${JOBS_BACKOFF} ->> 'until', '') COLLATE "C") > ${now.toISOString()})`;
}

/** The consecutive backoffs of the job kind the row is due for now. */
const JOB_BACKOFF_FAILURES = Prisma.sql`CASE
  WHEN COALESCE(${JOBS_BACKOFF} ->> 'job', '') = (${JOB_KIND})
    AND jsonb_typeof(${JOBS_BACKOFF} -> 'failures') = 'number'
  THEN LEAST((${JOBS_BACKOFF} ->> 'failures')::numeric, 1000)::int
  ELSE 0 END`;

/** A live row no lease holds and no backoff of its job waits on. */
function jobFree(now: Date): Prisma.Sql {
  return Prisma.sql`w.purged_at IS NULL AND w.archived_at IS NULL
    AND p.purged_at IS NULL AND ${leaseFree(now)} AND NOT ${jobBackedOff(now)}`;
}

/** A rebuild the `jobs` step advances: one not waiting for the user. */
const RECOVERY_JOB = Prisma.sql`(w.recovery_progress IS NOT NULL
  AND NOT ${waitsForUser('recovery_progress')})`;

/**
 * The `jobs` step's rebuilds whose own next attempt has passed, least
 * recently advanced first, at most `take`: the web core sweep resumes these
 * every minute, between the cron's runs.
 */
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

/** The step's rotation stamp ('' when never stamped), compared as bytes. */
function stampOf(step: CloudWorktreeReconcileStep): Prisma.Sql {
  return Prisma.sql`(COALESCE(${SWEEP} ->> ${step}::text, '') COLLATE "C")`;
}

/** The rows a step may advance, and the job each is due for. */
function stepQuery(
  step: CloudWorktreeReconcileStep,
  now: Date,
): {
  readonly predicate: Prisma.Sql;
  readonly job: Prisma.Sql;
  /** The job's backoff count (`jobs` only; 0 for every other step). */
  readonly backoffFailures?: Prisma.Sql;
} {
  switch (step) {
    case 'jobs':
      return {
        job: JOB_KIND,
        backoffFailures: JOB_BACKOFF_FAILURES,
        // A setup cancelled into retention is not a job (C1): retained rows
        // are never selected, and a lease on one is refused anyway. A job
        // backed off waits out its window.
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
      // A retained unfinished setup may own a late VM only by its pending
      // name claim. Discovery and stops retry here, independently of purge.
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
      // Only once the Core purge completed: until then the trash sweep's
      // purge owns the row, refs included.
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
      // A request whose sweep backoff has passed, on a READY worktree no job
      // holds; the rename's own claim re-checks every fence under the locks.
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
      // Every repository checked out, so the refresh can address each one.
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

/** One page of a step's due rows: oldest stamp first, after the keyset. */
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

/** The change a stamp makes to the job's backoff record. */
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

/**
 * Stamps an attempted row in its step's rotation, merged into the row's
 * provisioning progress (every other field is kept). A raw write: it moves
 * no revision and no `updated_at`, and nothing but the stamped step's order.
 */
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

/**
 * Lifts a row's job backoff (a user's own retry or replay advanced the job:
 * the sweep may resume it at once). A raw write, like the stamp.
 */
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

/** The selection and the rotation stamp, against the database. */
export const cloudWorktreeReconcileStore: Pick<
  CloudWorktreeReconcilePorts,
  'selectPage' | 'touch'
> = { selectPage, touch };
