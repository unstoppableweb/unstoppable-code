// ---------------------------------------------------------------------------
// The cloud run supervisor's state machine (CAN-6619, plan CP-19).
//
// The web core admits a cloud run (CP-18, `cloud-run-service.ts`); the run
// supervisor makes it run. For every admitted run it keeps one supervision
// record and drives it through runner incarnations: a lease epoch, a run
// sandbox (REG-3145), the runner process in it (REG-3144, which holds the
// sandbox's RUN lease, REG-3140), and the runner's relay attachment (CP-11).
//
// This module is the pure part: what to do next given the record and what
// the supervisor observed, and how each action's outcome changes the
// record. It does no I/O. `cloud-run-supervisor.ts` observes, runs the
// action through its ports and saves the record; the store fences each save
// by the worker's claim (`FOR UPDATE SKIP LOCKED` leases) and wakes the
// record again at `wakeAt`, the durable timer.
//
// Phases:
//
//   pending ─► provisioning ─► launching ─► running
//      ▲                                       │
//      │            releasing ◄────────────────┘ (and from any live phase)
//      └──────────────┤
//                     ├──► paused ──► pending (resume) / releasing (cancel)
//                     └──► ended
//
// - `pending`: the run needs an incarnation. `begin_incarnation` grants it
//   the next lease epoch and its incarnation id.
// - `provisioning`: the sandbox is created and started. A 429 from Core
//   queues the run (`sandbox_limit`, a slow timer that never gives up). A
//   FAILED or stuck sandbox is retried once in the same incarnation, then
//   abandoned for a new one.
// - `launching`: the runner process starts in the ready sandbox; once its
//   runner attaches over the relay, the run is sent to it: the portable
//   start for a fresh run, or the stored handoff and a resume for a run
//   that already checkpointed.
// - `running`: the supervisor renews the delegation lease and watches the
//   sandbox and the process. A relay detach is routine (sandbox egress drops
//   WebSockets about every four hours and idle ones after about 340 s,
//   REG-3141): it is never observed as a lost runner. Only Core's sandbox
//   and process state, or a lease the store refuses to renew, end an
//   incarnation unplanned.
// - `releasing`: the incarnation ends with an intent:
//   - `rollover`: the provider deadline warning (CP-16) arrived; the run is
//     checkpointed and its handoff stored, then it resumes on a new
//     incarnation;
//   - `pause`: the run paused for something only a person can answer; its
//     handoff is stored, the sandbox released, and a resume starts a new
//     incarnation;
//   - `park`: the run's only running work has been host waits (such as
//     `wait-for-agent-reply`) for `CLOUD_RUN_WAIT_PARK_AFTER_MS` (CAN-6857):
//     it is checkpointed, which pauses the waits at once, its handoff
//     stored and the sandbox released. It stays paused, parked, until a
//     wait is due (the turn it waits on settled, or its reply deadline
//     passed), then resumes on a new incarnation, where each wait asks
//     again and answers on the same turn;
//   - `host_lost`: the sandbox or the process is gone. A run with a stored
//     checkpoint resumes from it once on a new incarnation; after that, or
//     without a checkpoint, the run pauses with `host_lost`;
//   - `cancel`: the cancellation reaches the runner, then the sandbox goes;
//   - `end`: the run ended; the sandbox goes;
//   - `budget`: the run reached its spend or sandbox-hours cap (CAN-6881,
//     `cloud-run-limits.ts`): it is saved as for a pause, its sandbox
//     released, and it is paused with `budget_exhausted`, never failed. A
//     person's resume gives it one more of each cap, counted from where it
//     stopped;
//   - `abandon`: provisioning or launching failed for good before the
//     runner could have had the run; a new incarnation is tried, at most
//     `CLOUD_RUN_MAX_ABANDONED_INCARNATIONS` in a row. A launch whose
//     answers were lost may have reached the runner, so it ends as
//     `host_lost` instead: the run is never started again from scratch.
//   Every intent ends the lease epoch before the sandbox is deleted, so the
//   runner is fenced before its VM goes.
// - `paused`: no sandbox. A resume request moves it to `pending`; a cancel
//   ends it. A parked run also moves to `pending` once a wait is due.
// - `ended`: nothing more; the run's admission slot is released.
//
// A run paused only for transient provider errors keeps its sandbox and is
// resumed in place on desktop's pipeline backoff (30 s to 480 s, ten
// attempts). The same schedule retries an action that failed transiently
// (a Core or provider outage); past ten attempts each phase gives up as the
// design documents (docs/planning/2026-11-12-can-6619-cloud-run-supervisor/).
// ---------------------------------------------------------------------------

import type { CloudRunLocation } from './cloud-run-location';
import type { OperationStatus } from '@canopy/protocol/canopy-core';

export const CLOUD_RUN_SUPERVISION_PHASES = [
  'pending',
  'provisioning',
  'launching',
  'running',
  'releasing',
  'paused',
  'ended',
] as const;
export type CloudRunSupervisionPhase =
  (typeof CLOUD_RUN_SUPERVISION_PHASES)[number];

export const CLOUD_RUN_RELEASE_INTENTS = [
  'rollover',
  'pause',
  'park',
  'host_lost',
  'cancel',
  'end',
  'abandon',
  'budget',
] as const;
export type CloudRunReleaseIntent = (typeof CLOUD_RUN_RELEASE_INTENTS)[number];

/**
 * How long before a lease ends its last renewal is tried: past it, a
 * renewal that keeps failing gives up while the lease still holds.
 */
export const CLOUD_RUN_LEASE_SAFETY_MS = 60_000;

/**
 * Desktop's pipeline retry cadence for transient provider errors
 * (`PIPELINE_TRANSIENT_RETRY_DELAYS_MS`, `@canopy/execution-engine`
 * `agent-failures/backoff.ts`), which apps/web may not import: two tries per
 * delay, then double, ten attempts.
 */
export const CLOUD_RUN_TRANSIENT_RETRY_DELAYS_MS: readonly number[] = [
  30_000, 30_000, 60_000, 60_000, 120_000, 120_000, 240_000, 240_000, 480_000,
  480_000,
];
export const CLOUD_RUN_TRANSIENT_RETRY_MAX_ATTEMPTS =
  CLOUD_RUN_TRANSIENT_RETRY_DELAYS_MS.length;

/**
 * How long a budget release's checkpoint lets a run's running steps finish
 * before they pause (CAN-6881): a step about to finish does, and a long one
 * stops spending within a minute of the cap instead of running to its end.
 */
export const CLOUD_RUN_BUDGET_DRAIN_MS = 60_000;

/** How often a waiting phase looks again when nothing wakes it sooner. */
export const CLOUD_RUN_SUPERVISION_POLL_MS = 5_000;
/** How long a run past Core's sandbox limit waits before it asks again. */
export const CLOUD_RUN_SANDBOX_LIMIT_WAIT_MS = 60_000;
/** A sandbox still starting after this is stuck (Core never restarts one). */
export const CLOUD_RUN_SANDBOX_STUCK_MS = 5 * 60_000;
/**
 * How long a started process may take before its runner attaches. A
 * runner's first dial waits for the bundle to start; later reconnects are
 * routine and never timed.
 */
export const CLOUD_RUN_ATTACH_TIMEOUT_MS = 3 * 60_000;
/**
 * How long a release waits for a detached runner to come back to save or
 * cancel its run. Five minutes is the relay outage a runner survives
 * (CP-11); past it the release goes on without the runner.
 */
export const CLOUD_RUN_RELEASE_ATTACH_TIMEOUT_MS = 5 * 60_000;
/** How long a cancelled run's runner has to report the end. */
export const CLOUD_RUN_CANCEL_DRAIN_MS = 2 * 60_000;
/** New incarnations tried in a row after provisioning failed for good. */
export const CLOUD_RUN_MAX_ABANDONED_INCARNATIONS = 2;
/** Automatic resumes after host loss: once, from the last checkpoint. */
export const CLOUD_RUN_MAX_HOST_LOSS_RESUMES = 1;
/**
 * A transient provider pause this long after the last in-place resume
 * starts a new streak: the run recovered in between.
 */
export const CLOUD_RUN_PROVIDER_STREAK_MS = 15 * 60_000;
/** How long a paused run sleeps when nothing wakes it. */
export const CLOUD_RUN_PAUSED_WAKE_MS = 60 * 60_000;
/**
 * How long a run's only running work must be host waits before it is
 * parked (CAN-6857): a reply that comes sooner never costs a new sandbox.
 */
export const CLOUD_RUN_WAIT_PARK_AFTER_MS = 2 * 60_000;
/**
 * How often a parked run looks at its waits again when nothing wakes it: a
 * settled turn wakes it at once (`wakeParkedCloudRunWaits`), so this only
 * covers a wake that was lost.
 */
export const CLOUD_RUN_PARKED_WAKE_MS = 5 * 60_000;

/** The status reasons the supervisor records on a run it pauses or fails. */
export const CLOUD_RUN_SUPERVISOR_REASONS = {
  hostLost: 'host_lost',
  sandboxUnavailable: 'sandbox_unavailable',
  sandboxRefused: 'sandbox_refused',
  /**
   * A repository folder run that would have to go on in a new sandbox
   * (CAN-6672): its checkout lives only in the one it started in.
   */
  checkoutReleased: 'checkout_released',
  /**
   * The run reached its spend or sandbox-hours cap (CAN-6881): paused for a
   * person's resume, which gives it one more of each cap.
   */
  budgetExhausted: 'budget_exhausted',
} as const;

/**
 * A runner pause made only of provider usage limits is the run's AI Credits
 * session refusing calls past its ceiling, its spend cap, when the session
 * has too little left for another call, or, when the session can't be read,
 * once the run has used at least this share of its spend allowance: the
 * proxy refuses a call that would not fit, before the ledger shows the whole
 * cap spent.
 */
export const CLOUD_RUN_BUDGET_PAUSE_SHARE = 0.9;

/** The longest refusal sentence a release keeps for its run (CAN-6869). */
export const CLOUD_RUN_FAIL_MESSAGE_MAX = 512;

export interface CloudRunRelease {
  readonly intent: CloudRunReleaseIntent;
  /** The run's handoff is stored for the next incarnation. */
  readonly saved: boolean;
  /** The cancellation was sent to the runner. */
  readonly cancelSent: boolean;
  /**
   * A run that ended had its pipeline data and step transcripts kept from
   * its runner, or there was no runner to keep them from.
   */
  readonly kept: boolean;
  /** The incarnation's lease epoch ended and its credential was revoked. */
  readonly incarnationEnded: boolean;
  /** The sandbox delete was accepted. */
  readonly sandboxDeleted: boolean;
  /** Why an `end` release fails a run that has not ended. */
  readonly failReason: string | null;
  /**
   * What the run's person is told about that failure, when a refusal wrote
   * it for them (CAN-6869); absent in a release stored before it existed.
   */
  readonly failMessage?: string | null;
  /**
   * How the runner reported the run ended, kept when the release starts:
   * once the incarnation ends its runner client is closed and the report is
   * gone, while the run's record may not have caught up yet.
   */
  readonly reported: 'completed' | 'failed' | 'cancelled' | null;
}

/**
 * Where an incarnation's sandbox lives, pinned before its first create:
 * every create retry, read and teardown of the incarnation uses it, so a
 * runner layer rolled out meanwhile or a person who left never changes or
 * strands the incarnation's sandbox.
 */
export interface CloudRunIncarnationPlacement {
  readonly coreContextAccountId: string;
  readonly coreBillingProfileId: string;
  readonly vcpus: 1 | 2 | 4 | 8 | null;
  /** The recorded size's memory, the runner's budget (CAN-6325). */
  readonly memoryBytes?: number | null;
  readonly runnerLayer: { readonly digest: string; readonly url: string };
  /** Where the run executes (CAN-6672); absent for a global run. */
  readonly location?: CloudRunLocation;
  /** A worktree run's root mount folder, read when it was placed. */
  readonly hostedMount?: string | null;
  /**
   * When an incarnation in a sandbox it doesn't own was placed: its Core
   * processes start after it, so reads of the sandbox's process history
   * stop there.
   */
  readonly placedAt?: string;
}

/** One action that failed transiently, retried on the backoff. */
export interface CloudRunRetry {
  readonly action: CloudRunSupervisorActionKind;
  readonly attempts: number;
  /** When the action is tried again. */
  readonly dueAt: Date;
}

/** A run's supervision, as the store keeps it. */
export interface CloudRunSupervision {
  readonly operationId: string;
  readonly phase: CloudRunSupervisionPhase;
  /** 0 before the first incarnation; equal to its lease epoch after. */
  readonly incarnation: number;
  /** Core's `incarnationId` and the process idempotency key. */
  readonly incarnationId: string | null;
  /** Pinned by `place` before the incarnation's first sandbox create. */
  readonly placement: CloudRunIncarnationPlacement | null;
  readonly sandboxId: string | null;
  /** A FAILED or stuck sandbox was already retried in this incarnation. */
  readonly sandboxRetried: boolean;
  /**
   * This incarnation's sandbox create was sent: set, and saved, before the
   * create, so a release deletes a sandbox Core made even when its id was
   * never recorded.
   */
  readonly sandboxRequested: boolean;
  readonly processId: string | null;
  /**
   * This incarnation's runner may have the run: set, and saved, before the
   * launch is sent, so a worker that dies before the answer lands never
   * starts the run again from scratch.
   */
  readonly launched: boolean;
  /** A stored handoff exists; the next incarnation resumes from it. */
  readonly checkpointed: boolean;
  readonly release: CloudRunRelease | null;
  /** Automatic resumes after host loss so far. */
  readonly hostLossResumes: number;
  /** In-place resumes of transient provider pauses in a row. */
  readonly providerResumes: number;
  /** When the last in-place resume landed. */
  readonly providerResumedAt: Date | null;
  /** Incarnations abandoned in a row. */
  readonly abandoned: number;
  readonly retry: CloudRunRetry | null;
  /** When the delegation lease is next renewed while running. */
  readonly leaseRenewAt: Date | null;
  /**
   * Lease renewals that failed in a row, counted apart from `retry`, so a
   * renewal never resets the retry budget of the action under way.
   */
  readonly leaseRenewFailures: number;
  /**
   * When the incarnation's lease ends unless renewed: a failed renewal is
   * tried again before it, and given up while the lease still holds.
   */
  readonly leaseExpiresAt?: Date | null;
  /** When the phase's current wait began (stuck and attach timeouts). */
  readonly waitingSince: Date | null;
  /**
   * Since when the running run's only running work has been host waits
   * (CAN-6857); null while anything else runs.
   */
  readonly idleSince?: Date | null;
  /** The run is paused only because it was parked on its waits. */
  readonly waitParked?: boolean;
  /**
   * A park's save failed after its checkpoint may have paused the waits
   * (CAN-6857): a paused runner is parked again, however many reads of it
   * were missed meanwhile. Cleared when the park starts again or the runner
   * is seen running.
   */
  readonly parkRetry?: boolean;
  /**
   * The waits the run was parked on (their request keys): only these wake
   * it, never a wait record an earlier step left open.
   */
  readonly parkedWaitKeys?: readonly string[];
  /**
   * Sandbox time the run's released incarnations used, in milliseconds
   * (CAN-6881): its sandbox-hours cap counts it with the current one's.
   */
  readonly sandboxMs?: number;
  /** When the current incarnation's sandbox (or runner) started; null for none. */
  readonly sandboxSince?: Date | null;
  /**
   * What the run had used when a person last resumed it from its budget
   * (CAN-6881): its caps count from here. Null before any such resume.
   */
  readonly budgetFloor?: CloudRunBudgetFloor | null;
  /**
   * The run was paused for its budget (CAN-6881): its resume moves its
   * budget floor up. Kept on the record, since the run's own status reason
   * is not always read back.
   */
  readonly budgetPaused?: boolean;
  /**
   * The current incarnation's AI Credits session ceiling, fixed when it
   * began (its budget floor plus its owner's spend cap then), so every mint
   * retry for it sends the same request (CAN-6881). Null when the budget
   * wasn't read; the runner then reads the cap itself.
   */
  readonly sessionCeilingCredits?: number | null;
  /** The durable timer: when the store wakes this record again. */
  readonly wakeAt: Date;
  readonly lastError: string | null;
}

/** Where a run's caps count from after a person resumed it from its budget. */
export interface CloudRunBudgetFloor {
  /** AI Credits charged to the run then. */
  readonly spentCredits: number;
  /** Sandbox milliseconds it had used then. */
  readonly sandboxMs: number;
}

/** A new run's supervision, before its first incarnation. */
export function newCloudRunSupervision(
  operationId: string,
  now: Date,
): CloudRunSupervision {
  return {
    operationId,
    phase: 'pending',
    incarnation: 0,
    incarnationId: null,
    placement: null,
    sandboxId: null,
    sandboxRequested: false,
    sandboxRetried: false,
    processId: null,
    launched: false,
    checkpointed: false,
    release: null,
    hostLossResumes: 0,
    providerResumes: 0,
    providerResumedAt: null,
    abandoned: 0,
    retry: null,
    leaseRenewAt: null,
    leaseRenewFailures: 0,
    waitingSince: null,
    wakeAt: now,
    lastError: null,
  };
}

/** The sandbox as Core reports it; `unknown` when Core could not be read. */
export type CloudRunSandboxState =
  | 'starting'
  | 'ready'
  | 'failed'
  | 'gone'
  | 'unknown';

/**
 * Why Core reports a runner process ended (REG-3144 outcome causes, its
 * `lost` record causes, and the start and supervision failures).
 */
export type CloudRunProcessEndCause =
  | 'owner'
  | 'deadline'
  | 'provider_stop'
  | 'crash'
  | 'exited'
  | 'daemon_lost'
  | 'start_failed'
  | 'supervision_lost';

export type CloudRunProcessObservation =
  | { readonly state: 'unknown' }
  | {
      readonly state: 'starting' | 'running' | 'stopping';
      /** Core's one-hour deadline warning was recorded (CP-16). */
      readonly deadlineWarned: boolean;
    }
  | { readonly state: 'ended'; readonly cause: CloudRunProcessEndCause };

/** What the run's runner reports about the run, while one is attached. */
export interface CloudRunRunnerExecution {
  readonly status:
    | 'pending'
    | 'running'
    | 'paused'
    | 'success'
    | 'failure'
    | 'cancelled';
  /** A paused run's status reason kinds. */
  readonly statusReasonKinds: readonly string[];
  /**
   * The running run's only running steps are host waits the web core is
   * settling (CAN-6857), so a checkpoint would pause them at once.
   */
  readonly onlyHostWaits?: boolean;
  /** The request keys of those waits (`cloudHostRequestKey`). */
  readonly hostWaitKeys?: readonly string[];
}

/** What the supervisor reads before each decision. */
export interface CloudRunObservation {
  readonly now: Date;
  readonly run: {
    readonly status: OperationStatus;
    /** Why it is in its status, such as `host_lost`; null for none. */
    readonly statusReason?: string | null;
    readonly cancelRequested: boolean;
    /** A person asked to resume the run while it has no sandbox. */
    readonly resumeRequested: boolean;
    /**
     * A handoff of the run is stored, whether or not the save that stored
     * it reached the supervision's record.
     */
    readonly checkpointed?: boolean;
  };
  /** Null while the record names no sandbox. */
  readonly sandbox: CloudRunSandboxState | null;
  /** Null while the record names no process. */
  readonly process: CloudRunProcessObservation | null;
  readonly runner: {
    /** A runner of this incarnation is attached over the relay now. */
    readonly attached: boolean;
    /** Null while none is attached or it holds no run yet. */
    readonly execution: CloudRunRunnerExecution | null;
    /**
     * False when this worker took the incarnation over without its staging,
     * so it can't guard what the runner sends; true when unknown.
     */
    readonly guarded?: boolean;
  };
  /**
   * A parked run's waits (CAN-6857): whether one is due (its turn settled
   * or its reply deadline passed), and when the next deadline is. Read only
   * for a parked run; null when unread.
   */
  readonly waits?: {
    readonly due: boolean;
    readonly nextCheckAt: Date | null;
  } | null;
  /**
   * The run's spend and caps (CAN-6881); null when unread, which never
   * pauses a run. Read while it runs, waits for an incarnation or is asked
   * to resume.
   */
  readonly budget?: CloudRunBudgetObservation | null;
  /**
   * The budget read failed (null above is also a run or owner that's gone).
   * A run that needs an incarnation waits for a read, since its session's
   * ceiling is fixed from it; no running run is paused for it.
   */
  readonly budgetUnread?: boolean;
}

/** A run's spend against its caps, as the supervisor reads them. */
export interface CloudRunBudgetObservation {
  /** AI Credits charged to the run so far: the ledger's entries for it. */
  readonly spentCredits: number;
  /** AI Credits one run of its owner may be charged. */
  readonly spendCapCredits: number;
  /** Sandbox hours one run of its owner may use. */
  readonly sandboxHoursCap: number;
  /**
   * The run's AI Credits session: what it has spent (reservations in flight
   * included) and whether it has too little left under its ceiling for the
   * proxy to admit another call. Absent when unread.
   */
  readonly session?: {
    readonly spentCredits: number;
    readonly exhausted: boolean;
  };
}

const HOUR_MS = 60 * 60_000;

/** Sandbox milliseconds the run has used, the current incarnation's included. */
export function cloudRunSandboxMs(
  supervision: CloudRunSupervision,
  now: Date,
): number {
  const since = supervision.sandboxSince ?? null;
  return (
    (supervision.sandboxMs ?? 0) +
    (since === null ? 0 : Math.max(0, now.getTime() - since.getTime()))
  );
}

/** Whether the run reached a cap, or its spend is near enough with `share`. */
function overBudget(
  supervision: CloudRunSupervision,
  observation: CloudRunObservation,
  share = 1,
): boolean {
  const budget = observation.budget ?? null;
  if (budget === null) return false;
  const floor = supervision.budgetFloor ?? null;
  const spent = budget.spentCredits - (floor?.spentCredits ?? 0);
  const sandboxMs =
    cloudRunSandboxMs(supervision, observation.now) - (floor?.sandboxMs ?? 0);
  return (
    spent >= budget.spendCapCredits * share ||
    sandboxMs >= budget.sandboxHoursCap * HOUR_MS
  );
}

/**
 * Whether a runner pause made only of provider usage limits is the run's
 * AI Credits session stopping at its ceiling: the session says it has too
 * little left, or, unread, the run has used most of its allowance.
 */
function ceilingPause(
  supervision: CloudRunSupervision,
  observation: CloudRunObservation,
): boolean {
  const session = observation.budget?.session;
  return session === undefined
    ? overBudget(supervision, observation, CLOUD_RUN_BUDGET_PAUSE_SHARE)
    : session.exhausted;
}

/**
 * The budget release of a run whose sandbox is still starting (CAN-6881):
 * one the runner never took has nothing to save, so it goes straight to
 * ending its incarnation and deleting its sandbox.
 */
function startedBudgetRelease(
  supervision: CloudRunSupervision,
  now: Date,
): CloudRunSupervision {
  const next = startRelease(
    { ...supervision, budgetPaused: true },
    'budget',
    now,
  );
  return supervision.launched || next.release === null
    ? next
    : { ...next, release: { ...next.release, saved: true } };
}

/**
 * A resume moves a paused run on. One paused for its budget, or that reads
 * over it now, gets one more of each cap, counted from what it used.
 */
function resumed(
  supervision: CloudRunSupervision,
  observation: CloudRunObservation,
): CloudRunSupervision {
  // Paused for its budget by this record, or by a reason or spend that says
  // so: the 90% the ceiling pause leaves counts, so a run it stopped short
  // of its cap gets its next cap too.
  const forBudget =
    supervision.budgetPaused === true ||
    observation.run.statusReason ===
      CLOUD_RUN_SUPERVISOR_REASONS.budgetExhausted ||
    overBudget(supervision, observation) ||
    ceilingPause(supervision, observation);
  const budget = observation.budget ?? null;
  return {
    ...supervision,
    phase: 'pending',
    providerResumes: 0,
    retry: null,
    waitingSince: null,
    waitParked: false,
    // A budget it couldn't read leaves the run marked, so the next resume
    // moves its floor.
    budgetPaused: forBudget && budget === null,
    // The floor is what the run spent, or what its session counted with the
    // calls still settling, whichever is more: the next ceiling then always
    // admits calls again.
    ...(forBudget && budget !== null
      ? {
          budgetFloor: {
            spentCredits: Math.max(
              budget.spentCredits,
              budget.session?.spentCredits ?? 0,
            ),
            sandboxMs: cloudRunSandboxMs(supervision, observation.now),
          },
        }
      : {}),
  };
}

/** Banks the current incarnation's sandbox time once its sandbox is gone. */
function banked(
  supervision: CloudRunSupervision,
  now: Date,
): CloudRunSupervision {
  if ((supervision.sandboxSince ?? null) === null) return supervision;
  return {
    ...supervision,
    sandboxMs: cloudRunSandboxMs(supervision, now),
    sandboxSince: null,
  };
}

export type CloudRunSupervisorAction =
  | { readonly kind: 'wait'; readonly until: Date }
  | {
      readonly kind: 'begin_incarnation';
      readonly incarnation: number;
      /** Its AI Credits session's ceiling; null when the budget is unread. */
      readonly sessionCeilingCredits?: number | null;
    }
  | { readonly kind: 'place' }
  | {
      readonly kind: 'create_sandbox';
      /** The one retry of a FAILED or stuck sandbox in this incarnation. */
      readonly again?: true;
    }
  | { readonly kind: 'start_process' }
  | { readonly kind: 'launch_run'; readonly mode: 'start' | 'resume' }
  | { readonly kind: 'renew_lease' }
  | { readonly kind: 'resume_in_place' }
  | {
      readonly kind: 'save_run';
      /** A running run is checkpointed first; a paused one only exported. */
      readonly checkpoint: boolean;
      /**
       * How long the checkpoint lets running steps finish; the runner's
       * rollover drain when absent. A budget release passes
       * CLOUD_RUN_BUDGET_DRAIN_MS (CAN-6881).
       */
      readonly drainMs?: number;
    }
  | { readonly kind: 'cancel_run' }
  /** Keeps an ended run's pipeline data and step transcripts. */
  | { readonly kind: 'keep_run' }
  | {
      readonly kind: 'end_incarnation';
      readonly reason: CloudRunReleaseIntent;
    }
  | { readonly kind: 'delete_sandbox' }
  | {
      readonly kind: 'record_run';
      /**
       * `running` moves a run the supervisor paused back on as it resumes,
       * so the record says what the run does: its runner's last report
       * before the pause (a lost one says running) is never what reads show.
       */
      readonly status:
        | 'running'
        | 'paused'
        | 'failed'
        | 'cancelled'
        | 'completed';
      readonly reason: string | null;
      /** What a failed run's person is told about why (CAN-6869). */
      readonly message?: string | null;
    }
  | { readonly kind: 'finish' };

export type CloudRunSupervisorActionKind = CloudRunSupervisorAction['kind'];

/** What an action reports back. */
export type CloudRunActionOutcome =
  | {
      readonly ok: true;
      readonly incarnationId?: string;
      readonly placement?: CloudRunIncarnationPlacement;
      readonly sandboxId?: string;
      /**
       * A worktree's or Cowork project's sandbox's memory, as Core states its
       * size, from the wake that found it (CAN-6672).
       */
      readonly memoryBytes?: number;
      readonly processId?: string;
      /** When the renewed or new lease is next renewed. */
      readonly leaseRenewAt?: Date;
      /** When the renewed or new lease ends unless renewed again. */
      readonly leaseExpiresAt?: Date;
      /** The launch restored and resumed a stored handoff. */
      readonly resumed?: boolean;
    }
  | {
      readonly ok: false;
      /**
       * `transient`: retry on the backoff. `limit`: Core's per-account
       * sandbox limit (429). `refused`: a permanent refusal. `lease_lost`:
       * the lease epoch ended or was superseded, so this incarnation is
       * fenced.
       */
      readonly error: 'transient' | 'limit' | 'refused' | 'lease_lost';
      readonly message: string;
      /**
       * The message is copy written for the run's person, not Core's or a
       * transport's text: a refusal that ends the run shows it on the run
       * (CAN-6869).
       */
      readonly shown?: true;
      /**
       * The caught error behind a failure the message only summarizes. It
       * stays off the supervision's record; the supervisor logs it once, with
       * the action's own line, through the sanitized logger.
       */
      readonly cause?: unknown;
    };

function after(now: Date, ms: number): Date {
  return new Date(now.getTime() + ms);
}

function waitFor(now: Date, ms: number): CloudRunSupervisorAction {
  return { kind: 'wait', until: after(now, ms) };
}

function elapsed(since: Date | null, now: Date, ms: number): boolean {
  return since !== null && now.getTime() - since.getTime() >= ms;
}

function isTerminalRunStatus(status: OperationStatus): boolean {
  return (
    status === 'completed' || status === 'failed' || status === 'cancelled'
  );
}

function runnerEnded(observation: CloudRunObservation): boolean {
  return runnerReported(observation) !== null;
}

/** The end the runner reports for the run, as the run's record names it. */
function runnerReported(
  observation: CloudRunObservation,
): CloudRunRelease['reported'] {
  switch (observation.runner.execution?.status) {
    case 'success':
      return 'completed';
    case 'failure':
      return 'failed';
    case 'cancelled':
      return 'cancelled';
    default:
      return null;
  }
}

/** The sandbox or the process is gone: the host this incarnation ran on. */
function hostLost(observation: CloudRunObservation): boolean {
  return (
    observation.sandbox === 'gone' ||
    observation.sandbox === 'failed' ||
    observation.process?.state === 'ended'
  );
}

const TRANSIENT_PROVIDER_PAUSE = 'provider_temporarily_unavailable';

/**
 * Whether the runner is paused only by provider usage limits: what its AI
 * Credits session's ceiling stopping it reads as. The supervisor reads the
 * budget afresh to tell that from an ordinary usage limit (CAN-6881).
 */
export function cloudRunUsageLimitPause(
  execution: CloudRunRunnerExecution | null | undefined,
): boolean {
  return (
    execution?.status === 'paused' &&
    execution.statusReasonKinds.length > 0 &&
    execution.statusReasonKinds.every((kind) => kind === 'provider_usage_limit')
  );
}

/** A pause the runner can be resumed from in place on the backoff. */
function transientProviderPause(execution: CloudRunRunnerExecution): boolean {
  return (
    execution.statusReasonKinds.length > 0 &&
    execution.statusReasonKinds.every(
      (kind) => kind === TRANSIENT_PROVIDER_PAUSE,
    )
  );
}

/**
 * Whether the runner is paused only by a checkpoint (CAN-6199): the pause a
 * park's save left behind when it failed after checkpointing the run.
 */
function checkpointPause(execution: CloudRunRunnerExecution): boolean {
  return (
    execution.statusReasonKinds.length > 0 &&
    execution.statusReasonKinds.every((kind) => kind === 'host_rollover')
  );
}

/**
 * Parks a released run paused, saved before anything else is decided: the
 * store spends the resume that drove the incarnation when it saves the run
 * paused, so a resume whose launch gave up is never tried again on its own.
 */
function park(
  cleared: CloudRunSupervision,
  now: Date,
): {
  readonly supervision: CloudRunSupervision;
  readonly action: CloudRunSupervisorAction;
} {
  return {
    supervision: { ...cleared, phase: 'paused' },
    action: { kind: 'wait', until: now },
  };
}

/**
 * Whether the run's work lives only in its sandbox: a repository folder run
 * (CAN-6672) whose steps may have started. Its checkout is cut fresh from
 * the pinned commits in every sandbox, and the handoff carries the run's
 * state, not its checkout, so it never goes on in a new one.
 */
function checkoutBound(supervision: CloudRunSupervision): boolean {
  return (
    supervision.launched && supervision.placement?.location?.kind === 'project'
  );
}

function startRelease(
  supervision: CloudRunSupervision,
  requested: CloudRunReleaseIntent,
  now: Date,
  requestedReason: string | null = null,
  reported: CloudRunRelease['reported'] = null,
  requestedMessage: string | null = null,
): CloudRunSupervision {
  // A folder run that would pause, roll over or resume after a host loss
  // on a new sandbox ends instead: going on in a fresh checkout would run
  // its later steps without what its earlier ones changed.
  const unmovable =
    (requested === 'pause' ||
      requested === 'rollover' ||
      requested === 'host_lost' ||
      requested === 'budget') &&
    checkoutBound(supervision);
  const intent: CloudRunReleaseIntent = unmovable ? 'end' : requested;
  // A folder run can't pause for its budget either: it ends, saying why.
  const failReason = unmovable
    ? requested === 'budget'
      ? CLOUD_RUN_SUPERVISOR_REASONS.budgetExhausted
      : CLOUD_RUN_SUPERVISOR_REASONS.checkoutReleased
    : requestedReason;
  return {
    ...supervision,
    phase: 'releasing',
    release: {
      intent,
      saved: false,
      cancelSent: false,
      kept: false,
      incarnationEnded: supervision.incarnationId === null,
      sandboxDeleted:
        supervision.sandboxId === null && !supervision.sandboxRequested,
      failReason,
      // Said only for the reason it was given with, bounded as stored.
      failMessage:
        failReason === requestedReason && requestedMessage !== null
          ? requestedMessage.slice(0, CLOUD_RUN_FAIL_MESSAGE_MAX)
          : null,
      reported,
    },
    retry: null,
    waitingSince: now,
  };
}

/**
 * Moves the record for what was observed, before an action is chosen: a run
 * that ended or was cancelled starts its release from any live phase. Pure
 * and idempotent.
 */
export function observeCloudRunSupervision(
  supervision: CloudRunSupervision,
  observation: CloudRunObservation,
): CloudRunSupervision {
  const { now } = observation;
  if (supervision.phase === 'ended') return supervision;
  // A stored handoff is a checkpoint even when the worker that stored it
  // died before its record said so: a host loss resumes from it.
  if (observation.run.checkpointed === true && !supervision.checkpointed)
    return observeCloudRunSupervision(
      { ...supervision, checkpointed: true },
      observation,
    );
  const released = supervision.release?.intent;
  if (
    released !== 'end' &&
    released !== 'cancel' &&
    (isTerminalRunStatus(observation.run.status) || runnerEnded(observation))
  )
    return startRelease(
      supervision,
      'end',
      now,
      null,
      runnerReported(observation),
    );
  if (
    observation.run.cancelRequested &&
    released !== 'end' &&
    released !== 'cancel'
  )
    return startRelease(supervision, 'cancel', now);
  // A resume moves the run's budget floor from a budget it read, so one
  // asked while the budget can't be read waits in paused (CAN-6881).
  if (
    supervision.phase === 'paused' &&
    observation.run.resumeRequested &&
    observation.budgetUnread !== true
  )
    return resumed(supervision, observation);
  return supervision;
}

/**
 * The next action for an observed record. Returns `wait` when nothing is
 * due; the caller saves `until` as the record's durable timer.
 */
export function decideCloudRunSupervision(
  supervision: CloudRunSupervision,
  observation: CloudRunObservation,
): {
  readonly supervision: CloudRunSupervision;
  readonly action: CloudRunSupervisorAction;
} {
  const { now } = observation;
  let current = observeCloudRunSupervision(supervision, observation);
  // The lease epoch an incarnation holds is renewed whatever the phase
  // waits for, so a long sandbox queue or provider backoff never lets it
  // lapse under the runner.
  if (leaseRenewDue(current, now))
    return { supervision: current, action: { kind: 'renew_lease' } };
  // A cap reached while a step waits on its backoff wins over the retry: the
  // phase releases the run for its budget now (CAN-6881).
  if (
    current.retry !== null &&
    (current.phase === 'provisioning' ||
      current.phase === 'launching' ||
      current.phase === 'running') &&
    overBudget(current, observation)
  )
    current = { ...current, retry: null };
  if (current.retry !== null && now < current.retry.dueAt)
    return {
      supervision: current,
      action: {
        kind: 'wait',
        until: capByBudget(
          current,
          observation,
          capByLease(current, current.retry.dueAt),
        ),
      },
    };
  // Each phase either acts or moves to another phase and decides again; a
  // move never loops back within one decision.
  for (let moves = 0; moves < CLOUD_RUN_SUPERVISION_PHASES.length; moves += 1) {
    const step = decidePhase(current, observation);
    if (step.action !== null) {
      const action =
        step.action.kind === 'wait'
          ? {
              kind: 'wait' as const,
              until: capByBudget(
                step.supervision,
                observation,
                capByLease(step.supervision, step.action.until),
              ),
            }
          : step.action;
      return { supervision: step.supervision, action };
    }
    current = step.supervision;
  }
  return {
    supervision: current,
    action: {
      kind: 'wait',
      until: capByLease(current, after(now, CLOUD_RUN_SUPERVISION_POLL_MS)),
    },
  };
}

/** The record holds a lease epoch it must keep renewing. */
function holdsLease(supervision: CloudRunSupervision): boolean {
  if (supervision.incarnationId === null || supervision.leaseRenewAt === null)
    return false;
  switch (supervision.phase) {
    case 'provisioning':
    case 'launching':
    case 'running':
      return true;
    case 'releasing':
      return supervision.release?.incarnationEnded === false;
    default:
      return false;
  }
}

function leaseRenewDue(supervision: CloudRunSupervision, now: Date): boolean {
  return (
    holdsLease(supervision) &&
    supervision.leaseRenewAt !== null &&
    now >= supervision.leaseRenewAt
  );
}

/** A timer no later than the next lease renewal. */
/**
 * A wait before the run's release ends no later than the moment its live
 * sandbox reaches the run's hours cap (CAN-6881), so the supervisor wakes to
 * release it then rather than at a later retry or poll. Only the phases that
 * release at the cap are woken for it, and only before it: a run at its cap
 * releases in the same decision, and a release keeps its own timers.
 */
function capByBudget(
  supervision: CloudRunSupervision,
  observation: CloudRunObservation,
  until: Date,
): Date {
  const budget = observation.budget ?? null;
  if (
    budget === null ||
    (supervision.sandboxSince ?? null) === null ||
    (supervision.phase !== 'provisioning' &&
      supervision.phase !== 'launching' &&
      supervision.phase !== 'running')
  )
    return until;
  const left =
    budget.sandboxHoursCap * HOUR_MS -
    (cloudRunSandboxMs(supervision, observation.now) -
      (supervision.budgetFloor?.sandboxMs ?? 0));
  if (left <= 0) return until;
  const at = after(observation.now, left);
  return at < until ? at : until;
}

function capByLease(supervision: CloudRunSupervision, until: Date): Date {
  return holdsLease(supervision) &&
    supervision.leaseRenewAt !== null &&
    supervision.leaseRenewAt < until
    ? supervision.leaseRenewAt
    : until;
}

function decidePhase(
  supervision: CloudRunSupervision,
  observation: CloudRunObservation,
): {
  readonly supervision: CloudRunSupervision;
  readonly action: CloudRunSupervisorAction | null;
} {
  const { now } = observation;
  const act = (
    action: CloudRunSupervisorAction,
    next: CloudRunSupervision = supervision,
  ): {
    readonly supervision: CloudRunSupervision;
    readonly action: CloudRunSupervisorAction;
  } => ({ supervision: next, action });
  const move = (
    next: CloudRunSupervision,
  ): { readonly supervision: CloudRunSupervision; readonly action: null } => ({
    supervision: next,
    action: null,
  });

  switch (supervision.phase) {
    case 'ended':
      return act({ kind: 'wait', until: after(now, CLOUD_RUN_PAUSED_WAKE_MS) });

    case 'paused': {
      // A resume asked while the release was under way starts it now, as
      // does a parked run's wait that is due (CAN-6857).
      if (observation.run.resumeRequested) {
        // Its budget floor moves from a budget it read (CAN-6881): a resume
        // asked while the budget can't be read waits here, unspent, until
        // it can be, rather than starting from the old floor and pausing
        // again at once.
        if (observation.budgetUnread === true)
          return act(waitFor(now, CLOUD_RUN_SUPERVISION_POLL_MS));
        return move(resumed(supervision, observation));
      }
      if (supervision.waitParked === true && observation.waits?.due === true)
        return move({
          ...supervision,
          phase: 'pending',
          providerResumes: 0,
          retry: null,
          waitingSince: null,
          waitParked: false,
        });
      if (supervision.waitParked !== true)
        return act({
          kind: 'wait',
          until: after(now, CLOUD_RUN_PAUSED_WAKE_MS),
        });
      // Parked: look again at the next reply deadline, or on the slow
      // timer; a settled turn wakes the run sooner.
      const poll = after(now, CLOUD_RUN_PARKED_WAKE_MS);
      const deadline = observation.waits?.nextCheckAt ?? null;
      return act({
        kind: 'wait',
        until: deadline !== null && deadline < poll ? deadline : poll,
      });
    }

    case 'pending':
      // An incarnation's AI Credits ceiling is fixed from the budget as it
      // begins, so every mint retry for it sends one request (CAN-6881): a
      // budget that couldn't be read holds the start until it can be.
      if (observation.budgetUnread === true)
        return act(waitFor(now, CLOUD_RUN_SUPERVISION_POLL_MS));
      // A run over its budget starts no incarnation: it pauses for a
      // person's resume (CAN-6881).
      if (overBudget(supervision, observation)) {
        if (
          observation.run.status === 'paused' &&
          observation.run.statusReason ===
            CLOUD_RUN_SUPERVISOR_REASONS.budgetExhausted
        )
          return move({
            ...supervision,
            phase: 'paused',
            waitingSince: null,
            budgetPaused: true,
          });
        return act(
          {
            kind: 'record_run',
            status: 'paused',
            reason: CLOUD_RUN_SUPERVISOR_REASONS.budgetExhausted,
          },
          { ...supervision, budgetPaused: true },
        );
      }
      // A run the supervisor paused (a person's input, a lost host, an
      // owner or budget pause) runs again: its record says so before its
      // next incarnation begins, so no read shows it paused while it runs,
      // nor running while it waits (CAN-6919).
      if (observation.run.status === 'paused')
        return act({ kind: 'record_run', status: 'running', reason: null });
      return act({
        kind: 'begin_incarnation',
        incarnation: supervision.incarnation + 1,
        sessionCeilingCredits:
          observation.budget == null
            ? null
            : (supervision.budgetFloor?.spentCredits ?? 0) +
              observation.budget.spendCapCredits,
      });

    case 'provisioning': {
      // A cap reached while its sandbox starts releases it for its budget
      // there and then (CAN-6881): a sandbox that is slow to start bills
      // its time too.
      if (overBudget(supervision, observation))
        return move(startedBudgetRelease(supervision, now));
      if (supervision.placement === null) return act({ kind: 'place' });
      // Its sandbox time counts from the first create it asks for, saved
      // before the call: Core may create the sandbox and the answer be lost,
      // so a create retried or replayed later never drops that time.
      if (supervision.sandboxId === null)
        return act(
          { kind: 'create_sandbox' },
          {
            ...supervision,
            sandboxRequested: true,
            sandboxSince: supervision.sandboxSince ?? now,
          },
        );
      const sandbox = observation.sandbox;
      if (sandbox === 'ready')
        return move({ ...supervision, phase: 'launching', waitingSince: now });
      const stuck =
        sandbox === 'starting' &&
        elapsed(supervision.waitingSince, now, CLOUD_RUN_SANDBOX_STUCK_MS);
      if (sandbox === 'failed' || stuck) {
        // The retry counts once Core takes it; one that failed
        // transiently is tried again on the backoff.
        if (!supervision.sandboxRetried)
          return act({ kind: 'create_sandbox', again: true });
        return move(startRelease(supervision, 'abandon', now));
      }
      if (sandbox === 'gone')
        return move(startRelease(supervision, 'abandon', now));
      // Starting, or Core could not be read: look again.
      return act(waitFor(now, CLOUD_RUN_SUPERVISION_POLL_MS));
    }

    case 'launching': {
      // A cap reached before the runner takes the run releases it for its
      // budget (CAN-6881).
      if (overBudget(supervision, observation))
        return move(startedBudgetRelease(supervision, now));
      // An incarnation the run never reached is abandoned for a new one; a
      // launch already sent may have reached the runner, and that run is
      // never started again from scratch.
      const lost = startRelease(
        supervision,
        supervision.launched ? 'host_lost' : 'abandon',
        now,
      );
      if (hostLost(observation)) return move(lost);
      if (supervision.processId === null) return act({ kind: 'start_process' });
      // A worker that took the incarnation over without its staging can't
      // start the run: a new incarnation it stages can, unless a launch was
      // already sent (the incarnation then ends as host loss).
      if (observation.runner.attached && observation.runner.guarded === false)
        return move(lost);
      if (observation.runner.attached)
        return act(
          {
            kind: 'launch_run',
            mode: supervision.checkpointed ? 'resume' : 'start',
          },
          { ...supervision, launched: true },
        );
      if (elapsed(supervision.waitingSince, now, CLOUD_RUN_ATTACH_TIMEOUT_MS))
        return move(lost);
      return act(waitFor(now, CLOUD_RUN_SUPERVISION_POLL_MS));
    }

    case 'running': {
      if (hostLost(observation))
        return move(startRelease(supervision, 'host_lost', now));
      const process = observation.process;
      if (
        process !== null &&
        (process.state === 'running' || process.state === 'starting') &&
        process.deadlineWarned
      )
        return move(startRelease(supervision, 'rollover', now));
      // A worker that took the run over without its staging can't guard
      // what the runner sends, so it records none of it: the run moves to
      // an incarnation that worker stages.
      if (observation.runner.attached && observation.runner.guarded === false)
        return move(startRelease(supervision, 'rollover', now));
      const execution = observation.runner.execution;
      // A run that reached a cap pauses for its budget, whatever it does
      // (CAN-6881); so does one its AI Credits session's ceiling, its spend
      // cap, paused before the ledger shows the whole cap spent.
      if (
        overBudget(supervision, observation) ||
        (cloudRunUsageLimitPause(execution) &&
          ceilingPause(supervision, observation))
      )
        return move(
          startRelease({ ...supervision, budgetPaused: true }, 'budget', now),
        );
      if (execution?.status === 'paused') {
        // A park whose save failed after its checkpoint left the waits
        // paused (CAN-6857): the run still only waits, so the park is tried
        // again, never left as a pause for a person.
        if (
          checkpointPause(execution) &&
          supervision.parkRetry === true &&
          (supervision.parkedWaitKeys?.length ?? 0) > 0 &&
          !checkoutBound(supervision)
        )
          return move(
            startRelease(
              { ...supervision, idleSince: null, parkRetry: false },
              'park',
              now,
            ),
          );
        if (transientProviderPause(execution)) {
          // A pause long after the last resume starts a new streak.
          const current: CloudRunSupervision =
            supervision.waitingSince === null &&
            elapsed(
              supervision.providerResumedAt,
              now,
              CLOUD_RUN_PROVIDER_STREAK_MS,
            )
              ? { ...supervision, providerResumes: 0 }
              : supervision;
          if (current.providerResumes >= CLOUD_RUN_TRANSIENT_RETRY_MAX_ATTEMPTS)
            return move(startRelease(current, 'pause', now));
          const due = after(
            current.waitingSince ?? now,
            CLOUD_RUN_TRANSIENT_RETRY_DELAYS_MS[current.providerResumes] ??
              CLOUD_RUN_SUPERVISION_POLL_MS,
          );
          if (current.waitingSince === null || now < due)
            return act(
              { kind: 'wait', until: due },
              { ...current, waitingSince: current.waitingSince ?? now },
            );
          return act({ kind: 'resume_in_place' }, current);
        }
        return move(startRelease(supervision, 'pause', now));
      }
      // The supervisor records its pauses only once it releases the run, so
      // a paused record while this incarnation's runner runs it is stale: a
      // resume before resumes were recorded (CAN-6919) left it. Reads trust
      // the record over the runner, so it is put right first. A run whose
      // runner runs it while its record still says queued, as the start
      // left it, is recorded running too (CAN-6673): the admin list and its
      // status filter read the record, so a live run must not read queued.
      if (
        execution?.status === 'running' &&
        (observation.run.status === 'paused' ||
          observation.run.status === 'queued')
      )
        return act({ kind: 'record_run', status: 'running', reason: null });
      const seen =
        execution?.status === 'running' && supervision.waitingSince !== null
          ? { ...supervision, waitingSince: null }
          : supervision;
      // A runner seen running again no longer holds a failed park's pause.
      const next =
        execution?.status === 'running' && seen.parkRetry === true
          ? { ...seen, parkRetry: false }
          : seen;
      // A run that has only waited on its owner for a while gives its
      // sandbox back until a wait is due (CAN-6857). A folder run never
      // does: its checkout lives only in its sandbox.
      if (
        execution?.status === 'running' &&
        execution.onlyHostWaits === true &&
        !checkoutBound(next)
      ) {
        const since = next.idleSince ?? now;
        if (elapsed(since, now, CLOUD_RUN_WAIT_PARK_AFTER_MS))
          return move(
            startRelease(
              {
                ...next,
                idleSince: null,
                parkedWaitKeys: execution.hostWaitKeys ?? [],
              },
              'park',
              now,
            ),
          );
        return act(waitFor(now, CLOUD_RUN_SUPERVISION_POLL_MS), {
          ...next,
          idleSince: since,
        });
      }
      return act(
        waitFor(now, CLOUD_RUN_SUPERVISION_POLL_MS),
        next.idleSince === undefined || next.idleSince === null
          ? next
          : { ...next, idleSince: null },
      );
    }

    case 'releasing':
      return decideRelease(supervision, observation);
  }
}

function decideRelease(
  supervision: CloudRunSupervision,
  observation: CloudRunObservation,
): {
  readonly supervision: CloudRunSupervision;
  readonly action: CloudRunSupervisorAction | null;
} {
  const { now } = observation;
  const release = supervision.release;
  if (release === null)
    return {
      supervision: startRelease(supervision, 'end', now),
      action: null,
    };
  const act = (
    action: CloudRunSupervisorAction,
    next: CloudRunSupervision = supervision,
  ): {
    readonly supervision: CloudRunSupervision;
    readonly action: CloudRunSupervisorAction;
  } => ({ supervision: next, action });
  const withRelease = (
    patch: Partial<CloudRunRelease>,
  ): CloudRunSupervision => ({
    ...supervision,
    release: { ...release, ...patch },
  });

  // 1. Save the run for the next incarnation: a rollover checkpoints the
  // running run, a pause exports the paused one. A host that is gone has
  // nothing to save; neither does a runner that stays away.
  if (
    (release.intent === 'rollover' ||
      release.intent === 'pause' ||
      release.intent === 'park' ||
      release.intent === 'budget') &&
    !release.saved
  ) {
    const toHostLost = {
      supervision: {
        ...withRelease({ intent: 'host_lost' }),
        waitingSince: now,
      },
      action: null,
    };
    if (hostLost(observation)) return toHostLost;
    // Only a runner that stays away is given up on; an attached one gets
    // every attempt of its save's backoff.
    if (!observation.runner.attached) {
      if (
        elapsed(
          supervision.waitingSince,
          now,
          CLOUD_RUN_RELEASE_ATTACH_TIMEOUT_MS,
        )
      )
        return toHostLost;
      return act(waitFor(now, CLOUD_RUN_SUPERVISION_POLL_MS));
    }
    // A run still running is checkpointed first, whatever the intent: the
    // runner exports the handoff of a paused run only, and a pause release
    // can start over a running one (a lease that could not be renewed).
    const status = observation.runner.execution?.status;
    return act({
      kind: 'save_run',
      checkpoint:
        release.intent === 'rollover' ||
        release.intent === 'park' ||
        status === 'running' ||
        status === 'pending',
      // A run at its cap stops spending soon: a step still running gets a
      // short drain, not the rollover's, then pauses with the rest.
      ...(release.intent === 'budget'
        ? { drainMs: CLOUD_RUN_BUDGET_DRAIN_MS }
        : {}),
    });
  }

  // 2. Send the cancellation to a runner that has the run, and give it a
  // moment to report the end.
  if (
    release.intent === 'cancel' &&
    supervision.launched &&
    !hostLost(observation)
  ) {
    if (!release.cancelSent) {
      if (observation.runner.attached) return act({ kind: 'cancel_run' });
      if (
        !elapsed(
          supervision.waitingSince,
          now,
          CLOUD_RUN_RELEASE_ATTACH_TIMEOUT_MS,
        )
      )
        return act(waitFor(now, CLOUD_RUN_SUPERVISION_POLL_MS));
    } else if (
      !runnerEnded(observation) &&
      !isTerminalRunStatus(observation.run.status) &&
      !elapsed(supervision.waitingSince, now, CLOUD_RUN_CANCEL_DRAIN_MS)
    )
      return act(waitFor(now, CLOUD_RUN_SUPERVISION_POLL_MS));
  }

  // 3. Keep an ended run's pipeline data and step transcripts from its
  // runner while the incarnation still holds its epoch. A runner that is
  // gone or away has nothing to give; the run ends without them.
  if (
    (release.intent === 'end' || release.intent === 'cancel') &&
    !release.kept &&
    !release.incarnationEnded &&
    supervision.launched &&
    observation.runner.attached &&
    !hostLost(observation)
  )
    return act({ kind: 'keep_run' });

  // 4. Fence the incarnation, then delete its sandbox.
  if (!release.incarnationEnded)
    return act({ kind: 'end_incarnation', reason: release.intent });
  if (!release.sandboxDeleted) return act({ kind: 'delete_sandbox' });

  // 5. What follows the release.
  const cleared: CloudRunSupervision = {
    ...banked(supervision, now),
    release: null,
    incarnationId: null,
    placement: null,
    sandboxId: null,
    sandboxRequested: false,
    sandboxRetried: false,
    processId: null,
    launched: false,
    leaseRenewAt: null,
    leaseRenewFailures: 0,
    retry: null,
    waitingSince: null,
  };
  switch (release.intent) {
    case 'end': {
      if (!isTerminalRunStatus(observation.run.status))
        return act({
          kind: 'record_run',
          status: release.reported ?? 'failed',
          reason: release.reported === null ? release.failReason : null,
          message:
            release.reported === null ? (release.failMessage ?? null) : null,
        });
      // The phase ends only once `finish` lands, so a failed finish leaves
      // the record claimable for its retry.
      return act({ kind: 'finish' });
    }
    case 'cancel':
      if (!isTerminalRunStatus(observation.run.status))
        return act({ kind: 'record_run', status: 'cancelled', reason: null });
      return act({ kind: 'finish' });
    case 'rollover':
      return { supervision: { ...cleared, phase: 'pending' }, action: null };
    case 'park':
      // Paused on its waits, with its handoff stored: a due wait, a resume
      // or a cancel moves it on (CAN-6857). Its record keeps what the
      // runner reported.
      return park(
        { ...cleared, waitParked: true, idleSince: null, parkRetry: false },
        now,
      );
    case 'pause':
      // The run's record says paused before the supervision parks, so a
      // record that lags the runner does not stay running.
      if (observation.run.status !== 'paused')
        return act({ kind: 'record_run', status: 'paused', reason: null });
      return park(cleared, now);
    case 'budget':
      // Paused for its budget, never failed (CAN-6881): a person's resume
      // gives it one more of each cap.
      if (
        observation.run.status !== 'paused' ||
        observation.run.statusReason !==
          CLOUD_RUN_SUPERVISOR_REASONS.budgetExhausted
      )
        return act({
          kind: 'record_run',
          status: 'paused',
          reason: CLOUD_RUN_SUPERVISOR_REASONS.budgetExhausted,
        });
      return park(cleared, now);
    case 'abandon': {
      if (supervision.abandoned >= CLOUD_RUN_MAX_ABANDONED_INCARNATIONS)
        return act({
          kind: 'record_run',
          status: 'failed',
          reason: CLOUD_RUN_SUPERVISOR_REASONS.sandboxUnavailable,
        });
      return {
        supervision: {
          ...cleared,
          phase: 'pending',
          abandoned: supervision.abandoned + 1,
        },
        action: null,
      };
    }
    case 'host_lost': {
      if (
        supervision.checkpointed &&
        supervision.hostLossResumes < CLOUD_RUN_MAX_HOST_LOSS_RESUMES
      )
        return {
          supervision: {
            ...cleared,
            phase: 'pending',
            hostLossResumes: supervision.hostLossResumes + 1,
          },
          action: null,
        };
      // A run already paused for something else (it paused, then its host
      // was lost before its handoff was saved) is recorded host_lost too.
      if (
        observation.run.status !== 'paused' ||
        (observation.run.statusReason !== undefined &&
          observation.run.statusReason !==
            CLOUD_RUN_SUPERVISOR_REASONS.hostLost)
      )
        return act({
          kind: 'record_run',
          status: 'paused',
          reason: CLOUD_RUN_SUPERVISOR_REASONS.hostLost,
        });
      return park(cleared, now);
    }
  }
}

/** A lease renewal made while another action ran. */
export interface CloudRunLeaseRenewal {
  readonly leaseRenewAt: Date;
  readonly leaseExpiresAt: Date | null;
}

/**
 * Keeps a lease renewal made while an action ran, whatever the action
 * answered. An incarnation already let go keeps no lease.
 */
export function keepCloudRunLeaseRenewal(
  supervision: CloudRunSupervision,
  renewed: CloudRunLeaseRenewal,
): CloudRunSupervision {
  if (
    supervision.incarnationId === null ||
    supervision.release?.incarnationEnded === true
  )
    return supervision;
  return {
    ...supervision,
    leaseRenewAt: renewed.leaseRenewAt,
    leaseExpiresAt:
      renewed.leaseExpiresAt ?? supervision.leaseExpiresAt ?? null,
    leaseRenewFailures: 0,
  };
}

/**
 * Applies an action's outcome. A transient failure is retried on the
 * backoff; past its attempts each action gives up as the phase allows.
 */
export function applyCloudRunActionOutcome(
  supervision: CloudRunSupervision,
  action: CloudRunSupervisorAction,
  outcome: CloudRunActionOutcome,
  now: Date,
  /**
   * What the action was decided on: a failure's retry timer wakes no later
   * than its live sandbox reaches the hours cap (CAN-6881).
   */
  observation?: CloudRunObservation,
): CloudRunSupervision {
  if (action.kind === 'wait') return { ...supervision, wakeAt: action.until };
  if (!outcome.ok) {
    const failed = applyFailure(supervision, action, outcome, now);
    return observation === undefined
      ? failed
      : {
          ...failed,
          wakeAt: capByBudget(failed, observation, failed.wakeAt),
        };
  }
  const ok: CloudRunSupervision = {
    ...supervision,
    retry: null,
    lastError: null,
    wakeAt: now,
  };
  const release = ok.release;
  switch (action.kind) {
    case 'begin_incarnation':
      return {
        ...ok,
        phase: 'provisioning',
        incarnation: action.incarnation,
        incarnationId: outcome.incarnationId ?? null,
        placement: null,
        sandboxId: null,
        sandboxRetried: false,
        sandboxRequested: false,
        processId: null,
        launched: false,
        leaseRenewAt: outcome.leaseRenewAt ?? null,
        leaseExpiresAt: outcome.leaseExpiresAt ?? null,
        leaseRenewFailures: 0,
        waitingSince: now,
        sessionCeilingCredits: action.sessionCeilingCredits ?? null,
      };
    case 'place':
      return { ...ok, placement: outcome.placement ?? null };
    case 'create_sandbox':
      return {
        ...ok,
        sandboxId: outcome.sandboxId ?? ok.sandboxId,
        sandboxRetried: ok.sandboxRetried || action.again === true,
        waitingSince: now,
        // Set by the request already; a record from before keeps this.
        sandboxSince: ok.sandboxSince ?? now,
      };
    case 'start_process':
      return {
        ...ok,
        processId: outcome.processId ?? ok.processId,
        waitingSince: now,
      };
    case 'launch_run':
      return {
        ...ok,
        phase: 'running',
        launched: true,
        // A stored handoff the launch resumed is a checkpoint, whether or
        // not the save that stored it was recorded.
        checkpointed: ok.checkpointed || outcome.resumed === true,
        abandoned: 0,
        waitingSince: null,
      };
    case 'renew_lease':
      // A renewal leaves another action's pending retry where it was.
      return {
        ...ok,
        retry: supervision.retry,
        leaseRenewAt: outcome.leaseRenewAt ?? null,
        leaseExpiresAt:
          outcome.leaseExpiresAt ?? supervision.leaseExpiresAt ?? null,
        leaseRenewFailures: 0,
      };
    case 'resume_in_place':
      return {
        ...ok,
        providerResumes: ok.providerResumes + 1,
        providerResumedAt: now,
        waitingSince: null,
      };
    case 'save_run':
      return release === null
        ? ok
        : {
            ...ok,
            checkpointed: true,
            release: { ...release, saved: true },
          };
    case 'keep_run':
      return release === null
        ? ok
        : { ...ok, release: { ...release, kept: true } };
    case 'cancel_run':
      return release === null
        ? ok
        : {
            ...ok,
            release: { ...release, cancelSent: true },
            waitingSince: now,
          };
    case 'end_incarnation':
      return release === null
        ? ok
        : { ...ok, release: { ...release, incarnationEnded: true } };
    case 'delete_sandbox':
      return release === null
        ? banked(ok, now)
        : {
            ...banked(ok, now),
            release: { ...release, sandboxDeleted: true },
          };
    case 'record_run':
      // A run the supervisor ended is finished on the next decision; one it
      // paused waits for a resume; one it resumed goes on to its next
      // incarnation.
      if (action.status === 'running') return ok;
      return action.status === 'paused'
        ? {
            ...banked(ok, now),
            phase: 'paused',
            release: null,
            incarnationId: null,
            placement: null,
            sandboxId: null,
            sandboxRequested: false,
            processId: null,
            launched: false,
            leaseRenewAt: null,
            waitingSince: null,
          }
        : release === null
          ? ok
          : {
              ...ok,
              release: {
                ...release,
                intent: release.intent === 'cancel' ? 'cancel' : 'end',
              },
            };
    case 'finish':
      return {
        ...banked(ok, now),
        phase: 'ended',
        release: null,
        incarnationId: null,
        placement: null,
        sandboxId: null,
        sandboxRequested: false,
        sandboxRetried: false,
        processId: null,
        launched: false,
        leaseRenewAt: null,
        leaseRenewFailures: 0,
        waitingSince: null,
        wakeAt: after(now, CLOUD_RUN_PAUSED_WAKE_MS),
      };
  }
}

function applyFailure(
  supervision: CloudRunSupervision,
  action: Exclude<CloudRunSupervisorAction, { kind: 'wait' }>,
  outcome: Extract<CloudRunActionOutcome, { ok: false }>,
  now: Date,
): CloudRunSupervision {
  const failed: CloudRunSupervision = {
    ...supervision,
    lastError: outcome.message.slice(0, 512),
  };
  if (outcome.error === 'limit')
    // Core's per-account sandbox limit: the run waits in line, however long.
    // No sandbox was made, so its time starts again at the next request.
    return {
      ...failed,
      ...(action.kind === 'create_sandbox' && failed.sandboxId === null
        ? { sandboxSince: null }
        : {}),
      retry: null,
      wakeAt: capByLease(failed, after(now, CLOUD_RUN_SANDBOX_LIMIT_WAIT_MS)),
    };
  if (outcome.error === 'lease_lost' && supervision.incarnationId !== null) {
    // The incarnation is fenced, and nothing renews its epoch again;
    // whatever it ran is gone with it. One that never had the run is only
    // abandoned.
    // A launch the fence cut short may have reached the runner first.
    const mayHaveRun = supervision.launched || action.kind === 'launch_run';
    const fenced: CloudRunSupervision = {
      ...failed,
      leaseRenewAt: null,
      launched: mayHaveRun,
    };
    return supervision.phase === 'releasing'
      ? releaseStepDone(fenced, action, now)
      : {
          ...startRelease(fenced, mayHaveRun ? 'host_lost' : 'abandon', now),
          wakeAt: now,
        };
  }
  if (outcome.error === 'refused') {
    // Core refuses the sandbox as asked (no runtime image, a bad request):
    // another incarnation would be refused too.
    if (action.kind === 'create_sandbox' || action.kind === 'place')
      return {
        ...startRelease(
          // Core made no sandbox, so none of its time counts.
          failed.sandboxId === null
            ? { ...failed, sandboxSince: null }
            : failed,
          'end',
          now,
          CLOUD_RUN_SUPERVISOR_REASONS.sandboxRefused,
          null,
          // A refusal written for the person (a worktree that can't run
          // the pushed head, CAN-6869) says why on the run.
          outcome.shown === true ? outcome.message : null,
        ),
        wakeAt: now,
      };
    // A run the runner can't resume where it runs (an in-place resume would
    // drop its secrets, whose grant its start spent) resumes on a new
    // incarnation, whose activation grants that resume; it counts toward
    // the provider pause streak, so a pause that keeps coming parks it.
    if (action.kind === 'resume_in_place')
      return {
        ...startRelease(
          {
            ...failed,
            providerResumes: failed.providerResumes + 1,
            providerResumedAt: now,
          },
          'rollover',
          now,
        ),
        wakeAt: now,
      };
    return giveUp(failed, action, now);
  }
  if (action.kind === 'renew_lease') {
    // A renewal that failed is next due after its backoff, not at the
    // renewal time it already missed; it counts apart from `retry`, so
    // the action under way keeps its own retry and budget.
    const failures = supervision.leaseRenewFailures + 1;
    const delay = CLOUD_RUN_TRANSIENT_RETRY_DELAYS_MS[failures - 1];
    // Retried before the lease ends, never after: past its last safe try
    // the renewal gives up while the lease still holds, so the release
    // that follows saves the run before its runner is fenced.
    const expires = supervision.leaseExpiresAt ?? null;
    const lastTry =
      expires === null
        ? null
        : new Date(expires.getTime() - CLOUD_RUN_LEASE_SAFETY_MS);
    if (
      delay === undefined ||
      (lastTry !== null && now.getTime() >= lastTry.getTime())
    )
      return giveUp(failed, action, now);
    const due = after(now, delay);
    return {
      ...failed,
      leaseRenewAt: lastTry !== null && lastTry < due ? lastTry : due,
      leaseRenewFailures: failures,
      wakeAt: now,
    };
  }
  const attempts =
    supervision.retry?.action === action.kind
      ? supervision.retry.attempts + 1
      : 1;
  const delay = CLOUD_RUN_TRANSIENT_RETRY_DELAYS_MS[attempts - 1];
  if (delay !== undefined) {
    const dueAt = after(now, delay);
    return {
      ...failed,
      retry: { action: action.kind, attempts, dueAt },
      wakeAt: capByLease(failed, dueAt),
    };
  }
  return giveUp(failed, action, now);
}

/** A release step the fence made moot counts as done. */
function releaseStepDone(
  supervision: CloudRunSupervision,
  action: Exclude<CloudRunSupervisorAction, { kind: 'wait' }>,
  now: Date,
): CloudRunSupervision {
  const release = supervision.release;
  if (release === null) return { ...supervision, wakeAt: now };
  const done: CloudRunSupervision = {
    ...supervision,
    retry: null,
    wakeAt: now,
  };
  switch (action.kind) {
    case 'save_run':
    case 'renew_lease':
      // A park whose checkpoint failed gives up parking, not the run, while
      // its incarnation still holds the lease: the run goes on waiting
      // where it is and may park again after another delay (CAN-6857). A
      // runner a half-done checkpoint left paused is parked again at once,
      // since it can only wait. A fenced incarnation (its lease lost) is a host loss, as for
      // a rollover.
      if (
        !release.saved &&
        release.intent === 'park' &&
        supervision.leaseRenewAt !== null
      )
        return {
          ...done,
          phase: 'running',
          release: null,
          idleSince: now,
          parkRetry: true,
          waitingSince: null,
        };
      // Nothing is left to save from a fenced incarnation.
      return !release.saved &&
        (release.intent === 'rollover' ||
          release.intent === 'pause' ||
          release.intent === 'park' ||
          release.intent === 'budget')
        ? {
            ...done,
            release: { ...release, intent: 'host_lost' },
            waitingSince: now,
          }
        : done;
    case 'cancel_run':
      return { ...done, release: { ...release, cancelSent: true } };
    case 'keep_run':
      // The last saves stay; the run ends all the same.
      return { ...done, release: { ...release, kept: true } };
    case 'end_incarnation':
      return { ...done, release: { ...release, incarnationEnded: true } };
    default:
      return done;
  }
}

/**
 * An action that cannot succeed: each phase falls back to what keeps the
 * run safe. A sandbox delete never gives up (Core's orphan sweep is the
 * backstop, but the supervisor keeps asking on the longest delay).
 */
function giveUp(
  supervision: CloudRunSupervision,
  action: Exclude<CloudRunSupervisorAction, { kind: 'wait' }>,
  now: Date,
): CloudRunSupervision {
  const longest =
    CLOUD_RUN_TRANSIENT_RETRY_DELAYS_MS[
      CLOUD_RUN_TRANSIENT_RETRY_DELAYS_MS.length - 1
    ] ?? CLOUD_RUN_SANDBOX_LIMIT_WAIT_MS;
  switch (action.kind) {
    case 'begin_incarnation':
    case 'place':
    case 'create_sandbox':
    case 'start_process':
      return { ...startRelease(supervision, 'abandon', now), wakeAt: now };
    case 'launch_run':
      // A launch whose answers were lost may have reached the runner, so
      // the run is never started again from scratch: it ends as a host
      // loss, which resumes a checkpointed run and pauses any other for a
      // person.
      return {
        ...startRelease({ ...supervision, launched: true }, 'host_lost', now),
        wakeAt: now,
      };
    case 'renew_lease':
    case 'resume_in_place': {
      // Nothing renews the epoch again, so the release is not preempted
      // by a renewal; one already under way goes on as it was.
      const unrenewed: CloudRunSupervision = {
        ...supervision,
        leaseRenewAt: null,
        leaseRenewFailures: 0,
        // A renewal leaves the retry of the action under way where it was.
        retry: action.kind === 'renew_lease' ? supervision.retry : null,
        wakeAt: now,
      };
      return supervision.phase === 'releasing'
        ? unrenewed
        : { ...startRelease(unrenewed, 'pause', now), wakeAt: now };
    }
    case 'save_run':
    case 'cancel_run':
    case 'keep_run':
      return releaseStepDone(supervision, action, now);
    case 'end_incarnation':
      // The store would not end the epoch through ten attempts. The release
      // goes on: its relay client is already closed, the sandbox delete
      // takes the runner down with its VM, the epoch lapses unrenewed within
      // its TTL, and the next incarnation's grant supersedes it and revokes
      // its credential in one transaction (`grantWebCoreLeaseEpoch`).
      return releaseStepDone(supervision, action, now);
    case 'delete_sandbox':
    case 'record_run':
    case 'finish':
      return {
        ...supervision,
        retry: {
          action: action.kind,
          attempts: CLOUD_RUN_TRANSIENT_RETRY_MAX_ATTEMPTS,
          dueAt: after(now, longest),
        },
        wakeAt: capByLease(supervision, after(now, longest)),
      };
  }
}
