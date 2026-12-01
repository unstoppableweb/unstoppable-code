// ---------------------------------------------------------------------------
// The cloud run supervisor (CAN-6619, plan CP-19): the loop that drives each
// admitted cloud run through its state machine (`cloud-run-supervision.ts`).
//
// A worker claims due supervisions with `FOR UPDATE SKIP LOCKED` leases, as
// the digest, memory and routing backtest workers claim their rows
// (`cloud-run-supervision-store.ts`). For each claimed run it observes the
// run, its sandbox, its process and its runner, decides one action, runs it
// through a port, applies the outcome and saves the record under its claim,
// until the run only waits; the record's `wakeAt` is its durable timer.
// While one action runs (a checkpoint may drain for up to an hour) the
// claim is extended and the delegation lease kept renewed, so neither lapses
// under a slow action. A worker that dies leaves its claims to lapse; the
// next worker takes the runs over from their saved records. Every action is
// idempotent for that reason: a begin, create, start or launch replayed
// after a lost answer joins the first one.
//
// The ports are what PR 2 and later parts of CP-19 implement against Core
// (REG-3145 run sandboxes, REG-3144 processes and the RUN lease they hold),
// the run records (CAN-6162) and the web core's runner client (CAN-6170).
// The golden drives the loop against the CP-03 fake runner and a fake Core.
// ---------------------------------------------------------------------------

import { safeErrorMeta } from '@canopy/backend-logging';
import type { OperationStatus } from '@canopy/protocol/canopy-core';
import { webCoreCauseLogField } from './log-cause';
import {
  applyCloudRunActionOutcome,
  cloudRunUsageLimitPause,
  keepCloudRunLeaseRenewal,
  decideCloudRunSupervision,
  type CloudRunActionOutcome,
  type CloudRunBudgetObservation,
  type CloudRunIncarnationPlacement,
  type CloudRunLeaseRenewal,
  type CloudRunObservation,
  type CloudRunProcessObservation,
  type CloudRunReleaseIntent,
  type CloudRunRunnerExecution,
  type CloudRunSandboxState,
  type CloudRunSupervision,
  type CloudRunSupervisorAction,
} from './cloud-run-supervision';

/** A supervision a worker holds: the record and the claim that fences it. */
export interface CloudRunSupervisionClaim {
  /** The store's key for the claimed row. */
  readonly key: number;
  readonly supervision: CloudRunSupervision;
  /**
   * Advances on every save and wake: a save whose version a wake moved
   * keeps the earlier timer.
   */
  readonly version: number;
  /**
   * Set anew by every claim: saves, extensions and the release land only
   * under the claim that read the record, so a step of an earlier claim of
   * the same worker never writes over a later one.
   */
  readonly token: string;
}

/** Where supervisions are kept and claimed. */
export interface CloudRunSupervisionStore {
  /**
   * Starts a supervision for every admitted, live cloud run that has none.
   * Returns how many it started.
   */
  adopt(now: Date): Promise<number>;
  /**
   * Claims up to `limit` supervisions whose timer is due and whose claim
   * lapsed or is unheld, for `ttlMs`, skipping rows another worker locks.
   */
  claim(input: {
    readonly workerId: string;
    readonly limit: number;
    readonly ttlMs: number;
    readonly now: Date;
    /** Rows this worker is stepping now, left for the others due. */
    readonly skip?: readonly number[];
  }): Promise<CloudRunSupervisionClaim[]>;
  /**
   * Saves the record while this worker holds the claim; returns the saved
   * claim, or null once another worker took it. A wake that landed since
   * `version` was read keeps the earlier timer.
   */
  save(input: {
    readonly workerId: string;
    readonly claim: CloudRunSupervisionClaim;
    readonly supervision: CloudRunSupervision;
    readonly ttlMs: number;
    readonly now: Date;
  }): Promise<CloudRunSupervisionClaim | null>;
  /** Extends the claim; false once it was lost. */
  extend(input: {
    readonly workerId: string;
    readonly key: number;
    readonly token: string;
    readonly ttlMs: number;
    readonly now: Date;
  }): Promise<boolean>;
  /**
   * Extends every claim this worker still holds: the runs whose relay
   * client lives in this process. Returns how many.
   */
  extendHeld?(input: {
    readonly workerId: string;
    readonly ttlMs: number;
    readonly now: Date;
  }): Promise<number>;
  /** Lets the claim go, so the timer alone decides when it is next due. */
  release(input: {
    readonly workerId: string;
    readonly key: number;
    readonly token: string;
  }): Promise<void>;
}

/** The run as its operation records it. */
export interface CloudRunRecordView {
  readonly status: OperationStatus;
  /** Why it is in its status, such as `host_lost`; null for none. */
  readonly statusReason?: string | null;
  readonly cancelRequested: boolean;
  readonly resumeRequested: boolean;
  /** A handoff of the run is stored; omitted when not read. */
  readonly checkpointed?: boolean;
}

/** The run's operation, through the run records. */
export interface CloudRunSupervisorRuns {
  read(operationId: string): Promise<CloudRunRecordView | null>;
  /** Records what the supervisor decided for the run. */
  record(
    operationId: string,
    change: {
      readonly status:
        | 'running'
        | 'paused'
        | 'failed'
        | 'cancelled'
        | 'completed';
      readonly reason: string | null;
      /** What a failed run's person is told about why (CAN-6869). */
      readonly message?: string;
    },
  ): Promise<CloudRunActionOutcome>;
  /** Frees the run's admission slot and admits the next waiting runs. */
  finish(operationId: string): Promise<CloudRunActionOutcome>;
}

/** The incarnation the supervisor acts for. */
export interface CloudRunIncarnationRef {
  readonly operationId: string;
  readonly incarnation: number;
  readonly incarnationId: string;
  /**
   * The incarnation resumes the run from its stored handoff (CAN-6869):
   * an earlier one ran its steps. Absent or false, it starts the run.
   */
  readonly resumes?: boolean;
  /** Pinned before the first sandbox create; null until then. */
  readonly placement?: CloudRunIncarnationPlacement | null;
  /**
   * The AI Credits charged to the run when a person last resumed it from
   * its budget (CAN-6881): its spend cap counts from here, and its AI
   * Credits session's ceiling with it. Absent or 0 before any such resume.
   */
  readonly budgetFloorCredits?: number;
  /**
   * The incarnation's AI Credits session ceiling, fixed when it began, so a
   * retried mint sends the same request. Absent when its budget was unread.
   */
  readonly sessionCeilingCredits?: number;
}

/**
 * The delegation and its lease epochs (CAN-6162): an incarnation's epoch is
 * its number, granted once, so a begin replayed after a lost answer joins it.
 */
export interface CloudRunSupervisorLeases {
  begin(
    operationId: string,
    incarnation: number,
  ): Promise<CloudRunActionOutcome>;
  renew(incarnation: CloudRunIncarnationRef): Promise<CloudRunActionOutcome>;
  /** Ends the epoch and revokes its runner credential. */
  end(
    incarnation: CloudRunIncarnationRef,
    reason: CloudRunReleaseIntent,
  ): Promise<CloudRunActionOutcome>;
}

/** Run sandboxes and their runner process, through Core. */
export interface CloudRunSupervisorCore {
  /**
   * Pins where the incarnation's sandbox lives (its account, billing
   * profile, size and runner layer), answered as `placement`.
   */
  place(incarnation: CloudRunIncarnationRef): Promise<CloudRunActionOutcome>;
  createSandbox(
    incarnation: CloudRunIncarnationRef,
  ): Promise<CloudRunActionOutcome>;
  sandboxState(
    incarnation: CloudRunIncarnationRef,
    sandboxId: string,
  ): Promise<CloudRunSandboxState>;
  /**
   * Lets the incarnation's sandbox go: deletes a sandbox the run owns, or
   * stops its runner process (`processId`, when one started) in a worktree
   * or Cowork sandbox, which is never deleted (CAN-6672).
   */
  deleteSandbox(
    incarnation: CloudRunIncarnationRef,
    sandboxId: string,
    processId?: string | null,
  ): Promise<CloudRunActionOutcome>;
  startProcess(
    incarnation: CloudRunIncarnationRef,
    sandboxId: string,
  ): Promise<CloudRunActionOutcome>;
  processState(
    incarnation: CloudRunIncarnationRef,
    sandboxId: string,
    processId: string,
  ): Promise<CloudRunProcessObservation>;
}

/** The incarnation's runner over the relay, as the web core calls it. */
export interface CloudRunSupervisorRunner {
  attached(incarnation: CloudRunIncarnationRef): boolean;
  execution(
    incarnation: CloudRunIncarnationRef,
  ): Promise<CloudRunRunnerExecution | null>;
  /**
   * The portable start, or the stored handoff restored and resumed. A port
   * that finds a stored handoff resumes from it whatever the mode: a save
   * that landed while the record of it was lost (a worker that died between
   * them) is never started over from scratch.
   */
  launch(
    incarnation: CloudRunIncarnationRef,
    mode: 'start' | 'resume',
  ): Promise<CloudRunActionOutcome>;
  /** Resumes a run paused for transient provider errors where it runs. */
  resumeInPlace(
    incarnation: CloudRunIncarnationRef,
  ): Promise<CloudRunActionOutcome>;
  /**
   * Checkpoints a running run (or not), exports and stores its handoff.
   * `drainMs` is how long running steps may finish first; the rollover drain
   * when absent.
   */
  save(
    incarnation: CloudRunIncarnationRef,
    checkpoint: boolean,
    drainMs?: number,
  ): Promise<CloudRunActionOutcome>;
  cancel(incarnation: CloudRunIncarnationRef): Promise<CloudRunActionOutcome>;
  /** Keeps an ended run's pipeline data and step transcripts. */
  keep?(incarnation: CloudRunIncarnationRef): Promise<CloudRunActionOutcome>;
  /**
   * Drops the incarnation's relay client, once the events it already
   * received are recorded.
   */
  close(incarnation: CloudRunIncarnationRef): void | Promise<void>;
  /**
   * Whether this process holds a relay client for the run. A worker keeps
   * the claim of a run it holds one for, so another worker never opens a
   * second core leg that replaces it.
   */
  holds?(operationId: string): boolean;
  /**
   * False when this process took the incarnation over and could not
   * restore its staging, so it can't guard what the runner sends. Asked
   * only while the runner is attached; it settles once the staging was
   * read back.
   */
  guarded?(incarnation: CloudRunIncarnationRef): Promise<boolean>;
}

/**
 * A parked run's host waits (CAN-6857): whether one is due, its turn
 * settled or its reply deadline passed, and the next reply deadline.
 */
export interface CloudRunSupervisorWaits {
  /** `waitKeys`: the waits the run was parked on; empty reads every open one. */
  parked(
    operationId: string,
    now: Date,
    waitKeys: readonly string[],
  ): Promise<{ readonly due: boolean; readonly nextCheckAt: Date | null }>;
}

/** How the supervisor asks for a run's budget (CAN-6881). */
export interface CloudRunBudgetReadOptions {
  /**
   * Skip a kept read: a decision that turns on the latest spend, a usage
   * limit pause or a resume, never reads one from before the charge.
   */
  readonly fresh?: boolean;
  /**
   * The run's budget floor, so its AI Credits session's ceiling can be
   * raised to the floor plus a cap an administrator raised meanwhile.
   */
  readonly floorCredits?: number;
}

/** A run's spend and caps (CAN-6881). */
export interface CloudRunSupervisorBudget {
  /** Null when the run or its owner is gone. */
  read(
    operationId: string,
    options?: CloudRunBudgetReadOptions,
  ): Promise<CloudRunBudgetObservation | null>;
}

export interface CloudRunSupervisorDeps {
  readonly store: CloudRunSupervisionStore;
  readonly runs: CloudRunSupervisorRuns;
  readonly leases: CloudRunSupervisorLeases;
  readonly core: CloudRunSupervisorCore;
  readonly runner: CloudRunSupervisorRunner;
  /** A parked run's waits; without it a parked run waits for a resume. */
  readonly waits?: CloudRunSupervisorWaits;
  /** The run's spend and caps; without it no run pauses for its budget. */
  readonly budget?: CloudRunSupervisorBudget;
  readonly now: () => Date;
  /** How long a claim holds before another worker may take the run. */
  readonly claimTtlMs?: number;
  /** Runs one worker steps per claim. */
  readonly claimLimit?: number;
  /** Actions per run per claim, so one run cannot hold the worker. */
  readonly maxStepsPerClaim?: number;
  /**
   * How long a tick waits for the steps it started. A step still running
   * then (a checkpoint drains for up to an hour) goes on in the background,
   * and later ticks step the other runs meanwhile.
   */
  readonly tickBudgetMs?: number;
  /** Starts a keepalive for a long action; returns its stop. */
  readonly keepalive?: (
    tick: () => Promise<void>,
    everyMs: number,
  ) => () => void;
  readonly log?: (event: string, data: Record<string, unknown>) => void;
}

export const CLOUD_RUN_SUPERVISOR_CLAIM_TTL_MS = 60_000;
export const CLOUD_RUN_SUPERVISOR_CLAIM_LIMIT = 16;
export const CLOUD_RUN_SUPERVISOR_MAX_STEPS = 32;
export const CLOUD_RUN_SUPERVISOR_TICK_BUDGET_MS = 5_000;

export interface CloudRunSupervisor {
  /**
   * One pass: adopt new runs, claim the due ones and step each until it
   * waits, for at most the tick budget. Returns how many runs it started
   * stepping; a run still being stepped from an earlier tick is skipped.
   */
  tick(workerId: string): Promise<number>;
  /** Waits for every step still running, at shutdown. */
  drain(): Promise<void>;
}

function intervalKeepalive(
  tick: () => Promise<void>,
  everyMs: number,
): () => void {
  const timer = setInterval(() => {
    void tick();
  }, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createCloudRunSupervisor(
  deps: CloudRunSupervisorDeps,
): CloudRunSupervisor {
  const claimTtlMs = deps.claimTtlMs ?? CLOUD_RUN_SUPERVISOR_CLAIM_TTL_MS;
  const claimLimit = deps.claimLimit ?? CLOUD_RUN_SUPERVISOR_CLAIM_LIMIT;
  const maxSteps = deps.maxStepsPerClaim ?? CLOUD_RUN_SUPERVISOR_MAX_STEPS;
  const keepalive = deps.keepalive ?? intervalKeepalive;
  const tickBudgetMs = deps.tickBudgetMs ?? CLOUD_RUN_SUPERVISOR_TICK_BUDGET_MS;
  /** Steps still running, by claim key. */
  const inFlight = new Map<number, Promise<void>>();
  const log = deps.log ?? ((): void => undefined);

  function refOf(
    supervision: CloudRunSupervision,
  ): CloudRunIncarnationRef | null {
    return supervision.incarnationId === null
      ? null
      : {
          operationId: supervision.operationId,
          incarnation: supervision.incarnation,
          incarnationId: supervision.incarnationId,
          placement: supervision.placement,
          resumes: supervision.checkpointed,
          budgetFloorCredits: supervision.budgetFloor?.spentCredits ?? 0,
          ...(supervision.sessionCeilingCredits == null
            ? {}
            : { sessionCeilingCredits: supervision.sessionCeilingCredits }),
        };
  }

  async function observe(
    supervision: CloudRunSupervision,
    run: CloudRunRecordView,
  ): Promise<CloudRunObservation> {
    const now = deps.now();
    const ref = refOf(supervision);
    // Core reads never end an incarnation by failing: an outage reads
    // `unknown`, which no phase acts on.
    const sandbox =
      ref === null || supervision.sandboxId === null
        ? null
        : await deps.core
            .sandboxState(ref, supervision.sandboxId)
            .catch((): CloudRunSandboxState => 'unknown');
    const process =
      ref === null ||
      supervision.sandboxId === null ||
      supervision.processId === null
        ? null
        : await deps.core
            .processState(ref, supervision.sandboxId, supervision.processId)
            .catch((): CloudRunProcessObservation => ({ state: 'unknown' }));
    // A detached runner is routine (REG-3141): it reads as not attached and
    // with no execution, which only makes the phase wait.
    // An incarnation whose epoch ended is never reopened: no worker opens a
    // relay leg for it again, whichever worker let it go.
    const live = ref !== null && supervision.release?.incarnationEnded !== true;
    const attached = live && deps.runner.attached(ref);
    const execution =
      ref !== null && attached && supervision.launched
        ? await deps.runner.execution(ref).catch(() => null)
        : null;
    // A wait read that fails is not due: the run stays parked and looks
    // again on its timer.
    const waits =
      supervision.phase === 'paused' &&
      supervision.waitParked === true &&
      deps.waits !== undefined
        ? await deps.waits
            .parked(
              supervision.operationId,
              now,
              supervision.parkedWaitKeys ?? [],
            )
            .catch(() => ({ due: false, nextCheckAt: null }))
        : null;
    // The budget is read wherever one decision can reach it: while the run
    // runs or its sandbox starts, before it takes an incarnation, and in a
    // release or a paused run a resume or a due wait moves on, since those
    // reach `pending` within the same decision. A read that fails reads
    // nothing, which never pauses a run.
    let budgetUnread = false;
    const budget =
      deps.budget !== undefined &&
      (supervision.phase === 'running' ||
        supervision.phase === 'provisioning' ||
        supervision.phase === 'launching' ||
        supervision.phase === 'pending' ||
        supervision.phase === 'releasing' ||
        (supervision.phase === 'paused' &&
          (run.resumeRequested || supervision.waitParked === true)))
        ? await deps.budget
            .read(supervision.operationId, {
              fresh:
                (supervision.phase === 'running' &&
                  cloudRunUsageLimitPause(execution)) ||
                (supervision.phase === 'paused' && run.resumeRequested),
              floorCredits: supervision.budgetFloor?.spentCredits ?? 0,
            })
            .catch((): null => {
              budgetUnread = true;
              return null;
            })
        : null;
    return {
      now,
      budget,
      ...(budgetUnread ? { budgetUnread: true } : {}),
      run: {
        status: run.status,
        ...(run.statusReason === undefined
          ? {}
          : { statusReason: run.statusReason }),
        cancelRequested: run.cancelRequested,
        resumeRequested: run.resumeRequested,
        ...(run.checkpointed === undefined
          ? {}
          : { checkpointed: run.checkpointed }),
      },
      sandbox,
      process,
      runner: {
        attached,
        execution,
        guarded:
          ref === null ||
          !attached ||
          (await deps.runner.guarded?.(ref).catch(() => true)) !== false,
      },
      waits,
    };
  }

  async function perform(
    supervision: CloudRunSupervision,
    action: Exclude<CloudRunSupervisorAction, { kind: 'wait' }>,
  ): Promise<CloudRunActionOutcome> {
    const ref = refOf(supervision);
    const missing: CloudRunActionOutcome = {
      ok: false,
      error: 'refused',
      message: `No incarnation for ${action.kind}.`,
    };
    switch (action.kind) {
      case 'begin_incarnation':
        return deps.leases.begin(supervision.operationId, action.incarnation);
      case 'place':
        return ref === null ? missing : deps.core.place(ref);
      case 'create_sandbox':
        return ref === null ? missing : deps.core.createSandbox(ref);
      case 'start_process':
        return ref === null || supervision.sandboxId === null
          ? missing
          : deps.core.startProcess(ref, supervision.sandboxId);
      case 'launch_run':
        return ref === null ? missing : deps.runner.launch(ref, action.mode);
      case 'renew_lease':
        return ref === null ? missing : deps.leases.renew(ref);
      case 'resume_in_place':
        return ref === null ? missing : deps.runner.resumeInPlace(ref);
      case 'save_run':
        return ref === null
          ? missing
          : deps.runner.save(ref, action.checkpoint, action.drainMs);
      case 'keep_run':
        return ref === null || deps.runner.keep === undefined
          ? { ok: true }
          : deps.runner.keep(ref);
      case 'cancel_run':
        return ref === null ? missing : deps.runner.cancel(ref);
      case 'end_incarnation': {
        if (ref === null) return { ok: true };
        // The incarnation is being let go whatever the store answers: its
        // relay client closes now, so nothing more is sent to its runner.
        await deps.runner.close(ref);
        return deps.leases.end(ref, action.reason);
      }
      case 'delete_sandbox': {
        if (ref === null) return { ok: true };
        if (supervision.sandboxId !== null)
          return deps.core.deleteSandbox(
            ref,
            supervision.sandboxId,
            supervision.processId,
          );
        // A worktree or Cowork sandbox was only woken, never made: with no
        // sandbox recorded, no runner started in it (CAN-6672).
        if (
          ref.placement?.location !== undefined &&
          ref.placement.location.kind !== 'project'
        )
          return { ok: true };
        // A create was sent and its answer never recorded: Core answers a
        // replay of the incarnation's create with the sandbox it made (or
        // makes it now), and that sandbox is deleted. A create Core refuses,
        // or answers with the account's sandbox limit, left nothing to
        // delete.
        const created = await deps.core.createSandbox(ref);
        if (!created.ok)
          return created.error === 'refused' || created.error === 'limit'
            ? { ok: true }
            : created;
        return created.sandboxId === undefined
          ? { ok: true }
          : deps.core.deleteSandbox(ref, created.sandboxId);
      }
      case 'record_run':
        return deps.runs.record(supervision.operationId, {
          status: action.status,
          reason: action.reason,
          ...(action.message === undefined || action.message === null
            ? {}
            : { message: action.message }),
        });
      case 'finish':
        return deps.runs.finish(supervision.operationId);
    }
  }

  /** An action's outcome, and the lease renewal made while it ran. */
  interface KeptOutcome {
    readonly outcome: CloudRunActionOutcome;
    readonly renewed: CloudRunLeaseRenewal | null;
  }

  /**
   * Runs one action while keeping the claim and the delegation lease alive,
   * since a checkpoint drains for as long as an hour.
   */
  async function performKept(
    workerId: string,
    claim: CloudRunSupervisionClaim,
    supervision: CloudRunSupervision,
    action: Exclude<CloudRunSupervisorAction, { kind: 'wait' }>,
  ): Promise<KeptOutcome> {
    const ref = refOf(supervision);
    let renewAt = supervision.leaseRenewAt;
    let expiresAt = supervision.leaseExpiresAt ?? null;
    let renewed: CloudRunLeaseRenewal | null = null;
    // A renewal that gave up releases the run while the lease still holds;
    // the checkpoint that release drains keeps trying until the lease ends,
    // so a renewal service that recovers keeps the runner unfenced.
    const givenUp = renewAt === null && supervision.phase === 'releasing';
    // Keepalive ticks still under way when the action settles: a renewal
    // they commit is waited for, so the record keeps Core's latest lease.
    const ticking = new Set<Promise<void>>();
    const tick = async (): Promise<void> => {
      await deps.store
        .extend({
          workerId,
          key: claim.key,
          token: claim.token,
          ttlMs: claimTtlMs,
          now: deps.now(),
        })
        .catch(() => false);
      if (
        ref !== null &&
        action.kind !== 'renew_lease' &&
        action.kind !== 'end_incarnation' &&
        supervision.phase !== 'pending' &&
        // An ended incarnation's epoch is never renewed again: its TTL is
        // the fallback that fences it.
        supervision.release?.incarnationEnded !== true &&
        (renewAt === null
          ? givenUp && expiresAt !== null && deps.now() < expiresAt
          : deps.now() >= renewAt)
      ) {
        const outcome = await deps.leases.renew(ref).catch(() => null);
        if (outcome?.ok === true && outcome.leaseRenewAt !== undefined) {
          renewAt = outcome.leaseRenewAt;
          expiresAt = outcome.leaseExpiresAt ?? expiresAt;
          renewed = {
            leaseRenewAt: outcome.leaseRenewAt,
            leaseExpiresAt: expiresAt,
          };
        }
      }
    };
    const stop = keepalive(
      () => {
        const running = tick();
        ticking.add(running);
        void running.finally(() => ticking.delete(running));
        return running;
      },
      Math.max(1_000, Math.floor(claimTtlMs / 3)),
    );
    let outcome: CloudRunActionOutcome;
    try {
      outcome = await perform(supervision, action).catch(
        (error: unknown): CloudRunActionOutcome => ({
          ok: false,
          error: 'transient',
          message: messageOf(error),
          cause: error,
        }),
      );
    } finally {
      stop();
      await Promise.allSettled([...ticking]);
    }
    return { outcome, renewed };
  }

  async function step(
    workerId: string,
    claimed: CloudRunSupervisionClaim,
  ): Promise<void> {
    let claim = claimed;
    for (let steps = 0; steps < maxSteps; steps += 1) {
      const run = await deps.runs.read(claim.supervision.operationId);
      if (run === null) {
        // The run's records were deleted with their retention: nothing is
        // left to supervise.
        const saved = await deps.store.save({
          workerId,
          claim,
          supervision: { ...claim.supervision, phase: 'ended' },
          ttlMs: claimTtlMs,
          now: deps.now(),
        });
        if (saved !== null) claim = saved;
        return;
      }
      const observation = await observe(claim.supervision, run);
      const decided = decideCloudRunSupervision(claim.supervision, observation);
      const { action } = decided;
      // Every action is preceded by a save, which lands only while this
      // worker still holds the claim: a worker whose claim lapsed during
      // the reads, and that another worker took over, acts on nothing. The
      // save also keeps a transition the decision made (a release that
      // starts, what the runner reported), so a worker that dies or fails to
      // save after the action finishes the release from what was decided,
      // not from the state before it.
      if (action.kind !== 'wait') {
        const decidedSave = await deps.store.save({
          workerId,
          claim,
          supervision: decided.supervision,
          ttlMs: claimTtlMs,
          now: deps.now(),
        });
        if (decidedSave === null) return;
        // A wake that landed since the run was read moved the version past
        // this save's own bump. The save kept its earlier timer; the save
        // after the action compares against the version read, so it keeps
        // that timer too instead of writing a retry over it.
        claim =
          decidedSave.version === claim.version + 1
            ? decidedSave
            : { ...decidedSave, version: claim.version };
      }
      const { outcome, renewed }: KeptOutcome =
        action.kind === 'wait'
          ? { outcome: { ok: true }, renewed: null }
          : await performKept(workerId, claim, decided.supervision, action);
      const applied = applyCloudRunActionOutcome(
        decided.supervision,
        action,
        outcome,
        deps.now(),
        observation,
      );
      // A renewal made while the action ran is kept whatever the action
      // answered, so the record never holds a lease older than Core's.
      const next =
        renewed === null ? applied : keepCloudRunLeaseRenewal(applied, renewed);
      if (action.kind !== 'wait')
        log('cloud_run_supervisor.action', {
          operationId: next.operationId,
          incarnation: next.incarnation,
          phase: next.phase,
          action: action.kind,
          ok: outcome.ok,
          ...(outcome.ok ? {} : { error: outcome.error }),
          // The cause behind a failed action: logged here, once, and nowhere
          // below it, cut to fields safe to log (a Core error's message quotes
          // Core's response). A string `error` above is the outcome's kind.
          ...(outcome.ok || outcome.cause === undefined
            ? {}
            : { cause: webCoreCauseLogField(outcome.cause) }),
        });
      const saved = await deps.store.save({
        workerId,
        claim,
        supervision: next,
        ttlMs: claimTtlMs,
        now: deps.now(),
      });
      // Another worker took the run over: its record wins.
      if (saved === null) return;
      claim = saved;
      // The saved timer: a wake that landed meanwhile may have moved it on.
      if (saved.supervision.wakeAt > deps.now()) return;
    }
  }

  return {
    async drain() {
      await Promise.all([...inFlight.values()]);
    },

    async tick(workerId) {
      await deps.store.adopt(deps.now());
      const claims = await deps.store.claim({
        workerId,
        limit: claimLimit,
        ttlMs: claimTtlMs,
        now: deps.now(),
        skip: [...inFlight.keys()],
      });
      // Claimed runs step side by side, and a tick waits for them only
      // up to its budget, so one run's long action (a checkpoint drains for
      // up to an hour) never holds another run's lease renewals back.
      const started: Array<Promise<void>> = [];
      for (const claim of claims) {
        if (inFlight.has(claim.key)) continue;
        const stepping = (async (): Promise<void> => {
          try {
            await step(workerId, claim);
          } catch (error) {
            // A step error can be a storage failure that names the run's object
            // key or staging path, so only message-free error metadata (name,
            // code, stack frames) ships beside the operation id to Datadog.
            log('cloud_run_supervisor.step_failed', {
              operationId: claim.supervision.operationId,
              ...safeErrorMeta(error),
            });
          } finally {
            // A run whose relay client lives here stays this worker's: its
            // claim is kept (and extended by the worker) until it lets the
            // client go.
            if (deps.runner.holds?.(claim.supervision.operationId) !== true)
              await deps.store
                .release({ workerId, key: claim.key, token: claim.token })
                .catch(() => undefined);
          }
        })().finally(() => inFlight.delete(claim.key));
        inFlight.set(claim.key, stepping);
        started.push(stepping);
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.all(started),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, tickBudgetMs);
        }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
      return started.length;
    },
  };
}
