// ---------------------------------------------------------------------------
// Cloud workflow schedules fire (CAN-6914, plan CP-46): a schedule stored in
// the cloud (CAN-6183) starts its workflow there with every desktop closed.
//
// - The tick leases due schedules, as the cloud watcher poller does
//   (`FOR UPDATE SKIP LOCKED` with a lease), so two workers never decide the
//   same schedule at once. A schedule whose revision moved since its slot was
//   computed is armed again first: its next slot after its last change (no
//   more than a couple of minutes back), read in its IANA time zone
//   (`pipeline-schedule-clock.ts`).
// - Each slot that comes due is one `core.initiatedWork.run` operation,
//   keyed by the schedule and the slot (CAN-4144), and one durable firing
//   (`web_core_cloud_schedule_firings`, unique per schedule and slot) that
//   freezes the start. A tick that dies after recording a slot records it
//   again, which answers the first record, so a slot never fires twice,
//   however many workers tick or restart. Only then does the schedule move
//   on to its next slot. A slot missed while nothing ticked fires once, as
//   desktop's catch-up does; a one-time schedule fires once.
// - The drain starts each firing as its schedule's person, for the
//   schedule's run owner (its `executionContext`), through the run service
//   keyed by the firing, so a lapsed or retried start answers the run it
//   recorded. Before it starts: a schedule deleted or turned off since is
//   skipped; one whose previous run is still active is skipped, as on
//   desktop; an If command is refused, since nothing runs it in the cloud
//   yet; an owner the person no longer belongs to is refused; and a workflow
//   that needs the Orchestrator (`create-bot-entry`), or doesn't declare the
//   scope its destination runs in (`pipelineSupportsAutomationDestination`),
//   is refused.
// - The destination places the run: `global` nowhere, `project` in the cloud
//   project's folder, `task` in the cloud worktree (a Cowork project's task
//   in its project), and `new_worktree` in a worktree created for the firing
//   once it is ready. Destinations still naming a desktop's project read as
//   missing until the schedule names a cloud one (CP-47).
// - A refused start ends its firing; any other failure retries with backoff
//   until it gives up. The operation then ends with its gates and the run it
//   started.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  CORE_INITIATED_WORK_RUN_KIND,
  PipelineScheduleDestinationSchema,
  PipelineScheduleWorkflowSchema,
  initiatedWorkGateErrorCode,
  type InitiatedWorkArtifact,
  type InitiatedWorkGate,
  type InitiatedWorkGateOutcome,
  type InitiatedWorkRunRecord,
  type OperationFailure,
  type OperationOrigin,
  type OperationOwner,
  type PipelineScheduleDestination,
  type PipelineScheduleTrigger,
  type PipelineScheduleWorkflow,
} from '@canopy/protocol/canopy-core';
import type { PipelineExecutionScope } from '@canopy/protocol/pipelines';
import {
  PIPELINE_TARGET_NO_PROJECT_SCOPE_ERROR,
  pipelineSupportsAutomationDestination,
  type AutomationDestinationProjectKind,
} from '@canopy/pipeline-interop/automation-target';
import { getTriggerTypes, parsePipelineText } from '@canopy/pipeline-interop';
import { preflightCloudRun } from '@canopy/pipeline-interop/cloud-preflight';
import { normalizePipelineScopes } from '@canopy/pipeline-interop/scope';
import type { WebCoreSession } from './connections';
import { cloudHookRetryDelayMs } from './cloud-hooks';
import {
  decideRunOwnerMembership,
  runOwnerContext,
} from './cloud-run-owner-policy';
import {
  cloudRunAccountOf,
  type CloudRunStartRequest,
} from './cloud-run-service';
import { workflowSnapshotDefinitionId } from './cloud-run-workflow-snapshot-ids';
import { WebCoreError } from './operations';
import {
  CLOUD_SCHEDULE_UNAPPROVED_WORKFLOW,
  CLOUD_SCHEDULE_UNAPPROVED_WORKFLOW_MESSAGE,
  declaresWorkflowOnly,
  rawDeclaredTriggerTypes,
} from './cloud-schedule-approval';
import {
  nextScheduleSlot,
  type PipelineScheduleSlot,
} from './pipeline-schedule-clock';

/** The receipt caller of every schedule firing the cloud records. */
export const CLOUD_SCHEDULE_CALLER = 'cloud-schedules';
/** How often the supervisor worker ticks the schedules and drains firings. */
export const CLOUD_SCHEDULE_TICK_INTERVAL_MS = 20_000;
/** How long a tick holds a schedule it leased. */
export const CLOUD_SCHEDULE_LEASE_MS = 60_000;
/**
 * How far back a schedule armed again looks for its next slot: a slot due
 * just before the tick that armed it still fires, an old one doesn't.
 */
export const CLOUD_SCHEDULE_ARM_GRACE_MS = 2 * 60_000;
/** The most schedules one tick decides. */
export const CLOUD_SCHEDULE_TICK_MAX = 100;
/** How long a claimed start holds its firing before another drain retries it. */
export const CLOUD_SCHEDULE_LAUNCH_LEASE_MS = 2 * 60_000;
/** The starts a firing tries before it fails. */
export const CLOUD_SCHEDULE_LAUNCH_ATTEMPTS_MAX = 8;
/** The most firings one drain starts. */
export const CLOUD_SCHEDULE_DRAIN_MAX = 100;
/** How often a firing waiting for its new worktree looks again. */
export const CLOUD_SCHEDULE_WORKTREE_POLL_MS = 15_000;
/** How long a firing waits for its new worktree to be ready. */
export const CLOUD_SCHEDULE_WORKTREE_WAIT_MS = 30 * 60_000;
/** How old a firing operation with no firing must be before the sweep restores it. */
export const CLOUD_SCHEDULE_ORPHAN_GRACE_MS = 2 * 60_000;
/** The most worktree cleanups one sweep tries. */
export const CLOUD_SCHEDULE_CLEANUP_MAX = 20;
/** How long one sweep spends on worktree cleanups before it moves on. */
export const CLOUD_SCHEDULE_CLEANUP_BUDGET_MS = 10_000;
/** How many quick tries a worktree cleanup gets before it needs attention. */
export const CLOUD_SCHEDULE_CLEANUP_ATTEMPTS_MAX = 24;
/** How often a cleanup that needs attention is looked at again. */
export const CLOUD_SCHEDULE_CLEANUP_STUCK_RETRY_MS = 7 * 24 * 60 * 60_000;
/** The most operations one sweep changes. */
export const CLOUD_SCHEDULE_SWEEP_MAX = 200;

/** A schedule as the tick leased it. */
export interface CloudScheduleClaim {
  readonly scheduleId: string;
  readonly userId: number;
  readonly revision: number;
  readonly runOwner: string;
  readonly name: string;
  readonly sourcePipelineId: string;
  readonly sourceRecordId: string;
  readonly workflow: PipelineScheduleWorkflow;
  readonly trigger: PipelineScheduleTrigger;
  readonly runCondition: string | null;
  readonly inputs: Readonly<Record<string, string>>;
  readonly destination: PipelineScheduleDestination;
  readonly updatedAt: Date;
  readonly armedRevision: number | null;
  readonly nextFireAt: Date | null;
  readonly nextFireSlot: string | null;
  readonly lastFiredSlot: string | null;
  /**
   * The single-fire guard (CAN-6917): the latest slot fired anywhere,
   * including the desktop's before the schedule moved here.
   */
  readonly firedThrough: Date | null;
  /** The lease this claim holds; every write of the schedule requires it. */
  readonly leaseOwner: string;
}

/** A slot's start, frozen when it fired. */
export const CloudScheduleLaunchSchema = z.strictObject({
  v: z.literal(1),
  scheduleId: z.uuid(),
  revision: z.int().min(1),
  name: z.string().max(200),
  sourcePipelineId: z.string().min(1).max(512),
  sourceRecordId: z.string().min(1).max(512),
  runOwner: z.string().max(64),
  workflow: PipelineScheduleWorkflowSchema,
  inputs: z.record(z.string(), z.string()),
  destination: PipelineScheduleDestinationSchema,
  runCondition: z.string().nullable(),
  slot: z.strictObject({
    key: z.string().min(1).max(160),
    at: z.iso.datetime(),
  }),
  trigger: z.enum(['scheduled', 'catch_up']),
  timeZone: z.string().min(1).max(64),
});
export type CloudScheduleLaunch = z.output<typeof CloudScheduleLaunchSchema>;

export type CloudScheduleFiringStatus =
  | 'waiting'
  | 'launching'
  | 'launched'
  | 'skipped'
  | 'refused'
  | 'failed';

/** One slot's firing, as recorded. */
export interface CloudScheduleFiring {
  /** The firing's external id: its start's idempotency key. */
  readonly id: string;
  /** Its initiated-work operation's id. */
  readonly operationId: string;
  readonly scheduleId: string;
  readonly userId: number;
  readonly slotKey: string;
  readonly status: CloudScheduleFiringStatus;
  /** Null when its stored start no longer reads as one. */
  readonly launch: CloudScheduleLaunch | null;
  /** A `new_worktree` firing's worktree, once created. */
  readonly worktreeId: string | null;
  readonly executionId: string | null;
  /**
   * The start it sent the run service, kept before it is sent: a retry
   * whose run was recorded sends it again, which answers that run and
   * admits it when its admission was lost.
   */
  readonly startRequest: CloudRunStartRequest | null;
  /** The gate that stopped it, when one did. */
  readonly gate: InitiatedWorkGate | null;
  readonly attempts: number;
  readonly nextAttemptAt: Date | null;
  readonly leaseExpiresAt: Date | null;
  /** The claim it is launching under; null while it isn't launching. */
  readonly claimToken: string | null;
  readonly message: string | null;
  readonly failureCode: string | null;
  readonly createdAt: Date;
}

/** How a claimed firing changes. */
export type CloudScheduleFiringChange =
  | { readonly status: 'launched'; readonly executionId: string }
  | {
      readonly status: 'skipped' | 'refused' | 'failed';
      readonly gate: InitiatedWorkGate | null;
      readonly message: string;
      readonly failureCode: string | null;
      /**
       * The worktree this firing created that its settle leaves for cleanup
       * (an unapproved workflow refused after its worktree was made): the
       * cleanup intent is recorded in the same compare-and-set as the
       * refusal, and the sweep finishes it.
       */
      readonly worktreeId?: string;
    }
  | {
      readonly status: 'waiting';
      readonly attempts: number;
      readonly nextAttemptAt: Date;
      readonly message: string;
      readonly worktreeId?: string;
    };

/** The skip an unapproved workflow settles its firing with. */
export interface CloudScheduleUnapprovedSkip {
  readonly message: string;
  readonly failureCode: string;
  readonly worktreeId?: string;
}

/** A schedule as a firing reads it again before it starts. */
export interface CloudScheduleCurrent {
  readonly enabled: boolean;
  readonly revision: number;
}

export interface CloudScheduleStore {
  /**
   * Leases up to `limit` enabled schedules whose slot is due or whose
   * revision wasn't armed yet, and that no live lease holds.
   */
  claimDue(input: {
    readonly now: Date;
    readonly leaseOwner: string;
    readonly leaseUntil: Date;
    readonly limit: number;
  }): Promise<CloudScheduleClaim[]>;
  /**
   * Arms the claimed revision with its next slot (none: nothing is due);
   * false when the schedule changed or the lease was lost since.
   */
  arm(
    claim: CloudScheduleClaim,
    slot: PipelineScheduleSlot | null,
  ): Promise<boolean>;
  /**
   * Records the slot's operation once per receipt key, with its start, then
   * makes sure its firing exists. A retry answers the first record. The
   * slot counts toward the schedule's `firedThrough` first (CAN-6917).
   */
  recordFiring(input: {
    readonly receiptKey: string;
    readonly launch: CloudScheduleLaunch;
    readonly userId: number;
    readonly owner: OperationOwner;
    readonly origin: OperationOrigin;
    readonly now: Date;
  }): Promise<{ readonly operationId: string; readonly created: boolean }>;
  /**
   * Moves the claimed revision on past `fired` to `next` and releases the
   * lease; false when the schedule changed or the lease was lost since.
   */
  advance(
    claim: CloudScheduleClaim,
    fired: PipelineScheduleSlot,
    next: PipelineScheduleSlot | null,
    now: Date,
  ): Promise<boolean>;
  /** Releases the claim's lease, changing nothing else. */
  release(claim: CloudScheduleClaim): Promise<void>;
  /** The schedule's current state, or null once it is deleted. */
  current(scheduleId: string): Promise<CloudScheduleCurrent | null>;
  /**
   * Claims up to `limit` due firings (waiting and due, or a claim that
   * lapsed) until `leaseUntil`, each under one claim token: at most one per
   * schedule, its oldest, and none of a schedule another claim still holds
   * one of, with claims serialized, so a schedule's starts are decided one
   * at a time.
   */
  claimFirings(input: {
    readonly now: Date;
    readonly leaseUntil: Date;
    readonly limit: number;
  }): Promise<CloudScheduleFiring[]>;
  /** Keeps the start a launching firing sends, while its claim holds it. */
  prepareStart(
    firing: Pick<CloudScheduleFiring, 'id' | 'claimToken'>,
    request: CloudRunStartRequest,
  ): Promise<boolean>;
  /** Settles a launching firing while its claim still holds it. */
  settle(
    firing: Pick<CloudScheduleFiring, 'id' | 'claimToken'>,
    change: CloudScheduleFiringChange,
  ): Promise<boolean>;
  /**
   * The start keys of the schedule's cloud runs not yet ended, whoever they
   * ran for, so a change of owner never hides the last run: a firing's own
   * run (`cloudScheduleStartKey`) is answered by its keyed start, any other
   * is the previous run still active.
   */
  activeRunKeys(scheduleId: string): Promise<(string | null)[]>;
  /** The cloud run a firing's keyed start recorded, if any. */
  recordedRunOf(firingId: string): Promise<{
    readonly executionId: string;
    /** The scheduler cancelled it when the firing gave up (`abandonRun`). */
    readonly abandoned: boolean;
  } | null>;
  firingOf(operationId: string): Promise<CloudScheduleFiring | null>;
  /** Ends the operation with its record, unless it already ended. */
  completeRun(input: {
    readonly operationId: string;
    readonly record: InitiatedWorkRunRecord;
    readonly failure: OperationFailure | null;
    readonly now: Date;
  }): Promise<void>;
  /** Operations not yet ended whose firing has; at most `limit`. */
  unsettledRuns(limit: number): Promise<string[]>;
  /**
   * Adds the firing of operations recorded before `cutoff` that have none,
   * from their recorded start; answers how many it restored.
   */
  restoreOrphans(cutoff: Date, limit: number): Promise<number>;
  /** Deletes ended operations past their retention; answers how many. */
  sweepExpired(now: Date, limit: number): Promise<number>;
  /**
   * Skips a launching firing as an unapproved workflow under the firing's
   * row lock, which a scheduled start's run insert takes too: `run` when a
   * run of the firing is already recorded (it won the firing), `lost` when
   * the claim no longer holds it.
   */
  settleUnapproved(
    firing: Pick<CloudScheduleFiring, 'id' | 'claimToken'>,
    change: CloudScheduleUnapprovedSkip,
  ): Promise<'settled' | 'run' | 'lost'>;
  /**
   * Whether a keyed worktree create of this principal is still in flight:
   * its idempotency claim is pending and unexpired.
   */
  worktreeCreateInFlight(principalId: string, key: string): Promise<boolean>;
  /**
   * Firings settled as an unapproved workflow whose created worktree still
   * waits for cleanup and is due by `now`, the earliest due first; at most
   * `limit`.
   */
  pendingWorktreeCleanups(
    now: Date,
    limit: number,
  ): Promise<CloudScheduleFiring[]>;
  /**
   * Keeps a pending worktree cleanup for a later sweep: due at
   * `nextAttemptAt`, its tries counted in the skipped firing's `attempts`.
   */
  deferWorktreeCleanup(
    firingId: string,
    worktreeId: string,
    retry: { readonly attempts: number; readonly nextAttemptAt: Date },
  ): Promise<void>;
  /** Marks a pending worktree cleanup done, unless it changed since. */
  finishWorktreeCleanup(firingId: string, worktreeId: string): Promise<void>;
}

/** A cloud project a schedule's run may go to, as its run owner holds it. */
export interface CloudScheduleProject {
  readonly kind: 'repository' | 'cowork';
}

/** Where a schedule's runs go, read as the schedule's person. */
export interface CloudScheduleDestinations {
  /** The run owner's cloud project, or null when it has none by that id. */
  project(
    session: WebCoreSession,
    runOwner: string,
    projectId: string,
  ): Promise<CloudScheduleProject | null>;
  /** The project's worktree, or null when it has none by that id. */
  worktree(
    session: WebCoreSession,
    projectId: string,
    worktreeId: string,
  ): Promise<{
    readonly state: 'pending' | 'ready' | 'failed';
    /** Its project setup commands, every repository's: done, running or failed. */
    readonly setup: 'pending' | 'succeeded' | 'failed';
  } | null>;
  /** Whether a Cowork project has the task. */
  task(
    session: WebCoreSession,
    projectId: string,
    taskId: string,
  ): Promise<boolean>;
  /**
   * Creates a worktree once per key; throws `CloudScheduleRefusal` when the
   * create is refused.
   */
  createWorktree(
    session: WebCoreSession,
    create: {
      readonly projectId: string;
      readonly key: string;
      readonly baseWorktreeId?: string;
    },
  ): Promise<string>;
  /**
   * The id a keyed worktree create gives its worktree, known before the
   * create runs, so a firing records its cleanup intent even when another
   * worker's create is still in flight.
   */
  worktreeIdFor(session: WebCoreSession, key: string): Promise<string>;
  /**
   * Archives a worktree a firing created as the system would (it never
   * wakes a sleeping sandbox), cancelling its provisioning: `removed` once
   * it is no longer active, `absent` when no such worktree exists (yet),
   * `pending` when an archive is still under way or was blocked.
   */
  removeWorktree(
    session: WebCoreSession,
    projectId: string,
    worktreeId: string,
  ): Promise<'removed' | 'absent' | 'pending'>;
}

/** What a firing's workflow declares, as its run will read it. */
export interface CloudScheduleWorkflowFacts {
  readonly scopes: readonly PipelineExecutionScope[];
  /** It reaches the Orchestrator (`create-bot-entry`, a `bot_id`). */
  readonly orchestrator: boolean;
  /** It declares `workflow` without `dispatch` (CAN-5782). */
  readonly workflowOnly: boolean;
}

/** A refusal a destination or workflow read throws on purpose. */
export class CloudScheduleRefusal extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = 'CloudScheduleRefusal';
  }
}

export interface CloudScheduleDeps {
  readonly store: CloudScheduleStore;
  /** Whether cloud workflows are on for the schedule's person. */
  enabled(userId: number): Promise<boolean>;
  /** The schedule's person's session; null when they can't start runs. */
  session(userId: number, firingId: string): Promise<WebCoreSession | null>;
  /** The operation owner a run owner's runs are recorded under. */
  operationOwner(
    userId: number,
    runOwner: string,
  ): Promise<OperationOwner | null>;
  readonly destinations: CloudScheduleDestinations;
  /**
   * What the workflow declares, read as the run will read it; null for a
   * project workflow, read only from the run's checkout.
   */
  workflowFacts(
    session: WebCoreSession,
    input: { readonly definitionId: string; readonly owner: string },
  ): Promise<CloudScheduleWorkflowFacts | null>;
  /** Starts a cloud run; answers its execution id. */
  start(
    session: WebCoreSession,
    request: CloudRunStartRequest,
  ): Promise<string>;
  /**
   * Cancels a recorded run nothing admitted (its start's admission was
   * lost, or it still waits in the queue, after every resend failed), and
   * takes it out of the queue; `kept` when it was admitted or is running.
   */
  abandonRun(executionId: string): Promise<'cancelled' | 'kept'>;
  /** Names this worker's leases. */
  readonly leaseOwner: string;
  now(): Date;
  log?(event: string, data: Record<string, unknown>): void;
}

export interface CloudSchedules {
  /** Arms and fires the schedules that are due; answers how many slots it recorded. */
  tick(): Promise<number>;
  /** Starts the firings that are due; answers how many runs it started. */
  drain(): Promise<number>;
  /**
   * Restores firings a lost write left out, ends operations a failed
   * completion left open, and deletes ended ones past their retention.
   */
  sweep(): Promise<number>;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** The receipt key of one slot of one schedule. */
export function cloudScheduleReceiptKey(
  scheduleId: string,
  slotKey: string,
): string {
  return `cloud-schedule:${sha256(
    JSON.stringify([scheduleId.toLowerCase(), slotKey]),
  )}`;
}

/** The idempotency key a firing starts its cloud run with. */
export function cloudScheduleStartKey(firingId: string): string {
  return `cloud-schedule:${firingId}`;
}

/** The idempotency key a `new_worktree` firing creates its worktree with. */
export function cloudScheduleWorktreeKey(firingId: string): string {
  return `cloud-schedule:${firingId}:worktree`;
}

const TERMINAL: ReadonlySet<CloudScheduleFiringStatus> = new Set([
  'launched',
  'skipped',
  'refused',
  'failed',
]);

export function isCloudScheduleFiringEnded(firing: {
  readonly status: CloudScheduleFiringStatus;
}): boolean {
  return TERMINAL.has(firing.status);
}

const RUN_FAILED = 'core.initiatedWork.run.failed';
const TARGET_UNAVAILABLE = 'core.pipeline.targetUnavailable';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Where a firing's run goes, once it can go there. */
type Placement =
  | { readonly kind: 'place'; readonly place?: CloudRunStartRequest['place'] }
  | { readonly kind: 'wait'; readonly worktreeId: string };

/**
 * A firing's operation record once it ended: its gates, the run it started,
 * and how it ended. A stopping gate is recorded at its place; a start the
 * run service refused records only the gates it passed.
 */
export function cloudScheduleRunRecord(
  firing: Pick<
    CloudScheduleFiring,
    'status' | 'gate' | 'message' | 'failureCode' | 'executionId'
  >,
  decidedAt: Date,
): {
  readonly record: InitiatedWorkRunRecord;
  readonly failure: OperationFailure | null;
} {
  const at = decidedAt.toISOString();
  const gates: InitiatedWorkGateOutcome[] = [
    { gate: 'dedup', decision: 'passed', decidedAt: at },
  ];
  const stopped =
    firing.status === 'skipped' || firing.status === 'refused'
      ? firing.gate
      : null;
  const message = firing.message === null ? {} : { message: firing.message };
  if (stopped === 'pause')
    gates.push({
      gate: 'pause',
      decision: 'skipped',
      decidedAt: at,
      ...message,
    });
  else {
    gates.push({ gate: 'pause', decision: 'passed', decidedAt: at });
    if (stopped === 'owner')
      gates.push({
        gate: 'owner',
        decision: 'refused',
        decidedAt: at,
        ...message,
      });
    else {
      gates.push({ gate: 'owner', decision: 'passed', decidedAt: at });
      if (stopped !== null)
        gates.push({
          gate: stopped,
          decision: firing.status === 'skipped' ? 'skipped' : 'refused',
          decidedAt: at,
          ...message,
        });
    }
  }
  const artifacts: InitiatedWorkArtifact[] =
    firing.status === 'launched' && firing.executionId !== null
      ? [{ kind: 'pipelineExecution', id: firing.executionId, actionIndex: 0 }]
      : [];
  const disposition =
    artifacts.length > 0
      ? 'ran'
      : firing.status === 'skipped'
        ? 'skipped'
        : 'refused';
  const record: InitiatedWorkRunRecord = {
    disposition,
    gates,
    artifacts,
    result: null,
  };
  if (disposition !== 'refused') return { record, failure: null };
  return {
    record,
    failure: {
      kind: 'failed_precondition',
      message: firing.message ?? "The schedule's workflow didn't start.",
      retry: { kind: 'never' },
      code:
        firing.failureCode ??
        (stopped === null ? RUN_FAILED : initiatedWorkGateErrorCode(stopped)),
      details: record,
    },
  };
}

/**
 * What a workflow document declares for its schedule's checks: its scopes,
 * and whether it reaches the Orchestrator, as the cloud preflight reads it;
 * null when it doesn't read as a workflow (the run service refuses it).
 */
export function cloudScheduleWorkflowFactsOf(
  document: string,
): CloudScheduleWorkflowFacts | null {
  let pipeline: ReturnType<typeof parsePipelineText>;
  try {
    pipeline = parsePipelineText(document);
  } catch {
    // Jobs that don't parse still leave its `on` key to read: a
    // `workflow`-only one is skipped before it sets anything up.
    const raw = rawDeclaredTriggerTypes(document);
    return raw !== null && declaresWorkflowOnly(raw)
      ? { scopes: [], orchestrator: false, workflowOnly: true }
      : null;
  }
  // From the trigger declarations alone, so a malformed job can't hide a
  // `workflow`-only definition from its schedule's check (CAN-5782).
  const workflowOnly = declaresWorkflowOnly(getTriggerTypes(pipeline.on));
  try {
    const scopes = normalizePipelineScopes(pipeline.scope, 'scope');
    // In the widest scope, so only what the scope doesn't decide is left.
    const orchestrator = preflightCloudRun(pipeline, {
      scope: 'worktree',
    }).some((refusal) => refusal.reason === 'orchestrator');
    return { scopes, orchestrator, workflowOnly };
  } catch {
    // The run service refuses it; a `workflow`-only one is still skipped
    // as unapproved before it sets anything up.
    return workflowOnly
      ? { scopes: [], orchestrator: false, workflowOnly }
      : null;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function projectKindOf(
  project: CloudScheduleProject,
): AutomationDestinationProjectKind {
  return project.kind === 'cowork' ? 'cowork' : 'single-repo';
}

export function createCloudSchedules(deps: CloudScheduleDeps): CloudSchedules {
  const { store, destinations } = deps;
  const log = deps.log ?? ((): void => undefined);

  /** Fires one leased schedule's due slot; true when it recorded one. */
  async function fireClaim(
    claim: CloudScheduleClaim,
    now: Date,
    enabled: (userId: number) => Promise<boolean>,
  ): Promise<boolean> {
    let slot: PipelineScheduleSlot | null =
      claim.nextFireAt === null || claim.nextFireSlot === null
        ? null
        : { key: claim.nextFireSlot, at: claim.nextFireAt };
    if (claim.armedRevision !== claim.revision) {
      // Armed from its last change, never further back than the grace: a
      // revision saved long ago fires its next slot, not a missed one. Nor
      // at or before the last slot fired anywhere (CAN-6917): a desktop's
      // clock ahead of this one fired it before the schedule moved here.
      const after = new Date(
        Math.max(
          claim.updatedAt.getTime(),
          now.getTime() - CLOUD_SCHEDULE_ARM_GRACE_MS,
          claim.firedThrough?.getTime() ?? 0,
        ),
      );
      slot = nextScheduleSlot(claim.trigger, after);
      // The slot it fired last never fires again (a one-time schedule saved
      // again, or a change that keeps its slot).
      if (slot !== null && slot.key === claim.lastFiredSlot)
        slot = nextScheduleSlot(claim.trigger, slot.at);
      if (!(await store.arm(claim, slot))) return false;
    }
    if (slot === null || slot.at.getTime() > now.getTime()) {
      await store.release(claim);
      return false;
    }
    const following = nextScheduleSlot(claim.trigger, slot.at);
    // A slot nothing fired while no worker ran is caught up once, as on
    // desktop; the ones it covers don't fire.
    const catchUp =
      following !== null && following.at.getTime() <= now.getTime();
    const next =
      following === null || !catchUp
        ? following
        : nextScheduleSlot(claim.trigger, now);
    let recorded = false;
    if (await enabled(claim.userId)) {
      const owner = await deps.operationOwner(claim.userId, claim.runOwner);
      if (owner === null) {
        log('cloud_schedule.owner_unreadable', {
          scheduleId: claim.scheduleId,
        });
      } else {
        const launch: CloudScheduleLaunch = {
          v: 1,
          scheduleId: claim.scheduleId,
          revision: claim.revision,
          name: claim.name,
          sourcePipelineId: claim.sourcePipelineId,
          sourceRecordId: claim.sourceRecordId,
          runOwner: claim.runOwner,
          workflow: claim.workflow,
          inputs: { ...claim.inputs },
          destination: claim.destination,
          runCondition: claim.runCondition,
          slot: { key: slot.key, at: slot.at.toISOString() },
          trigger: catchUp ? 'catch_up' : 'scheduled',
          timeZone: claim.trigger.timeZone,
        };
        const origin: OperationOrigin = {
          kind: 'automation',
          sourceId: claim.scheduleId,
          occurrenceKey: slot.key,
          context: {
            scheduleId: claim.scheduleId,
            revision: claim.revision,
            sourcePipelineId: claim.sourcePipelineId,
            sourceRecordId: claim.sourceRecordId,
            scheduledFor: slot.at.toISOString(),
            trigger: launch.trigger,
            timeZone: launch.timeZone,
            executionLocation: 'cloud',
          },
        };
        const result = await store.recordFiring({
          receiptKey: cloudScheduleReceiptKey(claim.scheduleId, slot.key),
          launch,
          userId: claim.userId,
          owner,
          origin,
          now,
        });
        recorded = result.created;
      }
    } else {
      // As for hooks, nothing is recorded while cloud workflows are off for
      // the person; the slot passes.
      log('cloud_schedule.disabled', { scheduleId: claim.scheduleId });
    }
    if (!(await store.advance(claim, slot, next, now)))
      // Changed since: the next tick arms the new revision; the slot it
      // recorded keeps its firing.
      log('cloud_schedule.advance_lost', { scheduleId: claim.scheduleId });
    return recorded;
  }

  async function settleRunIfDone(operationId: string): Promise<void> {
    const firing = await store.firingOf(operationId);
    if (firing === null || !isCloudScheduleFiringEnded(firing)) return;
    const now = deps.now();
    const { record, failure } = cloudScheduleRunRecord(firing, now);
    await store.completeRun({ operationId, record, failure, now });
  }

  const stop = (
    status: 'skipped' | 'refused',
    gate: InitiatedWorkGate | null,
    message: string,
    failureCode: string | null = null,
  ): CloudScheduleFiringChange => ({ status, gate, message, failureCode });

  /** Where the firing's run goes, or why it can't go there yet. */
  async function placementOf(
    session: WebCoreSession,
    firing: CloudScheduleFiring,
    launch: CloudScheduleLaunch,
    facts: CloudScheduleWorkflowFacts | null,
  ): Promise<Placement | CloudScheduleFiringChange> {
    const { destination } = launch;
    const refuseTarget = (message: string): CloudScheduleFiringChange =>
      stop('refused', 'executionContext', message, TARGET_UNAVAILABLE);
    const scopeRefusal = (
      projectKind: AutomationDestinationProjectKind | undefined,
    ): CloudScheduleFiringChange | null =>
      facts === null ||
      pipelineSupportsAutomationDestination(
        facts.scopes,
        destination.kind,
        projectKind,
      )
        ? null
        : refuseTarget(
            destination.kind === 'global'
              ? PIPELINE_TARGET_NO_PROJECT_SCOPE_ERROR
              : "This workflow doesn't declare the scope its schedule's destination runs in.",
          );
    if (destination.kind === 'global')
      return scopeRefusal(undefined) ?? { kind: 'place' };
    const { workspaceId } = destination;
    // A desktop's project id names no cloud project: CP-47 re-points it.
    const project = UUID.test(workspaceId)
      ? await destinations.project(session, launch.runOwner, workspaceId)
      : null;
    if (project === null)
      return refuseTarget(
        "This schedule's project isn't a cloud project of its owner. Choose a cloud project for it.",
      );
    // Before the scope check, which refuses this pair too but with a reason
    // that names the workflow instead of the project.
    if (destination.kind === 'new_worktree' && project.kind === 'cowork')
      return refuseTarget(
        "A Cowork project can't create a new worktree each run. Choose the project folder or an existing task.",
      );
    const refused = scopeRefusal(projectKindOf(project));
    if (refused !== null) return refused;
    if (
      (destination.kind === 'project' || destination.kind === 'new_worktree') &&
      destination.repoId !== undefined
    )
      return refuseTarget(
        "Cloud schedules can't run in one repository of a project yet. Choose the whole project.",
      );
    switch (destination.kind) {
      case 'project':
        return { kind: 'place', place: { projectId: workspaceId } };
      case 'task': {
        if (project.kind === 'cowork')
          return (await destinations.task(
            session,
            workspaceId,
            destination.taskId,
          ))
            ? { kind: 'place', place: { projectId: workspaceId } }
            : refuseTarget(
                'This task is no longer available. Choose another task.',
              );
        const worktree = UUID.test(destination.taskId)
          ? await destinations.worktree(
              session,
              workspaceId,
              destination.taskId,
            )
          : null;
        if (worktree === null || worktree.state === 'failed')
          return refuseTarget(
            'This task is no longer available. Choose another task.',
          );
        if (worktree.state === 'pending')
          return { kind: 'wait', worktreeId: destination.taskId };
        return {
          kind: 'place',
          place: { projectId: workspaceId, worktreeId: destination.taskId },
        };
      }
      case 'new_worktree': {
        // A desktop's task names no cloud worktree to base on: dropping it
        // would base the run on the default branch instead.
        if (
          destination.baseWorktreeId !== undefined &&
          !UUID.test(destination.baseWorktreeId)
        )
          return refuseTarget(
            "This schedule's base task isn't a cloud task. Choose a cloud task for it.",
          );
        // Keyed by the firing: a retried create answers the worktree the
        // first one made.
        const worktreeId =
          firing.worktreeId ??
          (await destinations.createWorktree(session, {
            projectId: workspaceId,
            key: cloudScheduleWorktreeKey(firing.id),
            ...(destination.baseWorktreeId === undefined
              ? {}
              : { baseWorktreeId: destination.baseWorktreeId }),
          }));
        const worktree = await destinations.worktree(
          session,
          workspaceId,
          worktreeId,
        );
        if (
          worktree === null ||
          worktree.state === 'failed' ||
          worktree.setup === 'failed'
        )
          return refuseTarget(
            "The schedule's new worktree couldn't be set up.",
          );
        // Ready once its setup commands finished too, as a create-worktree
        // step that waits for setup is.
        if (worktree.state === 'pending' || worktree.setup === 'pending')
          return { kind: 'wait', worktreeId };
        return { kind: 'place', place: { projectId: workspaceId, worktreeId } };
      }
    }
  }

  /**
   * Archives a worktree an unapproved firing created, then marks its cleanup
   * done; true once nothing is left to do. A worktree a recorded run of the
   * firing owns is never archived: the run won the firing. One that doesn't
   * exist yet keeps the intent until a create still in flight would have
   * given up, so a create that lands late is still removed.
   */
  /** When a cleanup that couldn't finish is tried again. */
  function cleanupRetryAt(attempts: number): Date {
    return new Date(
      deps.now().getTime() +
        (attempts >= CLOUD_SCHEDULE_CLEANUP_ATTEMPTS_MAX
          ? CLOUD_SCHEDULE_CLEANUP_STUCK_RETRY_MS
          : cloudHookRetryDelayMs(attempts)),
    );
  }

  async function cleanUpWorktree(
    firing: Pick<CloudScheduleFiring, 'id' | 'createdAt' | 'attempts'>,
    session: WebCoreSession,
    projectId: string,
    worktreeId: string,
  ): Promise<boolean> {
    const finish = async (): Promise<true> => {
      await store.finishWorktreeCleanup(firing.id, worktreeId);
      return true;
    };
    // Tried again later with backoff, until it gives up.
    const later = async (reason: string): Promise<false> => {
      const attempts = firing.attempts + 1;
      // Past its last quick try it needs attention (an archive that waits
      // for the person's choice, say): it stays recorded, looked at again
      // once a week, and is logged each time, never dropped.
      const stuck = attempts >= CLOUD_SCHEDULE_CLEANUP_ATTEMPTS_MAX;
      if (stuck)
        log('cloud_schedule.worktree_cleanup_needs_attention', {
          firingId: firing.id,
          worktreeId,
          attempts,
          reason,
        });
      await store.deferWorktreeCleanup(firing.id, worktreeId, {
        attempts,
        nextAttemptAt: cleanupRetryAt(attempts),
      });
      return false;
    };
    try {
      const recorded = await store.recordedRunOf(firing.id);
      if (recorded !== null && !recorded.abandoned) return await finish();
      // Read before the worktree, so a create that commits between the two
      // reads is still seen as in flight or as made.
      const inFlight = await store.worktreeCreateInFlight(
        session.principalId,
        cloudScheduleWorktreeKey(firing.id),
      );
      const result = await destinations.removeWorktree(
        session,
        projectId,
        worktreeId,
      );
      if (result === 'removed') return await finish();
      if (result === 'pending') return await later('archive pending');
      // Not made (yet): kept while a create holds its claim, and through
      // the wait window a create could still start in.
      if (
        inFlight ||
        deps.now().getTime() - firing.createdAt.getTime() <=
          CLOUD_SCHEDULE_WORKTREE_WAIT_MS + CLOUD_SCHEDULE_ORPHAN_GRACE_MS
      )
        return await later('worktree not made yet');
      return await finish();
    } catch (error) {
      log('cloud_schedule.worktree_cleanup_failed', {
        firingId: firing.id,
        worktreeId,
        error: errorMessage(error),
      });
      return later('cleanup failed');
    }
  }

  /** A start that failed for now: retried with backoff until it gives up. */
  async function retryLater(
    firing: CloudScheduleFiring,
    error: unknown,
  ): Promise<boolean> {
    const attempts = firing.attempts + 1;
    log('cloud_schedule.start_failed', {
      firingId: firing.id,
      scheduleId: firing.scheduleId,
      attempts,
      error: errorMessage(error),
    });
    if (attempts >= CLOUD_SCHEDULE_LAUNCH_ATTEMPTS_MAX) {
      // A run its start recorded is its own once something admitted it; one
      // nothing admitted would wait forever and hold the schedule's later
      // slots, so it is cancelled.
      const recorded = await store.recordedRunOf(firing.id);
      const kept =
        recorded !== null &&
        (await deps.abandonRun(recorded.executionId)) === 'kept';
      await store.settle(
        firing,
        recorded !== null && kept
          ? { status: 'launched', executionId: recorded.executionId }
          : {
              status: 'failed',
              gate: null,
              message:
                recorded === null
                  ? "The schedule's workflow couldn't start."
                  : "The schedule's run couldn't be admitted, so it was cancelled.",
              failureCode: RUN_FAILED,
            },
      );
      return recorded !== null && kept;
    }
    await store.settle(firing, {
      status: 'waiting',
      attempts,
      nextAttemptAt: new Date(
        deps.now().getTime() + cloudHookRetryDelayMs(attempts),
      ),
      message: "The schedule's workflow couldn't start yet.",
    });
    return false;
  }

  /**
   * A firing whose run an earlier start recorded: the start it kept is sent
   * again, keyed as before, so the run service answers that run and admits
   * it when its admission was lost; then the firing is that run's.
   */
  async function resume(
    firing: CloudScheduleFiring,
    recorded: string,
  ): Promise<boolean> {
    const request = firing.startRequest;
    if (request === null) {
      // Nothing to resend (a start is always kept before it is sent): the
      // run is its own once admitted, and cancelled otherwise.
      const kept = (await deps.abandonRun(recorded)) === 'kept';
      await store.settle(
        firing,
        kept
          ? { status: 'launched', executionId: recorded }
          : {
              status: 'failed',
              gate: null,
              message:
                "The schedule's run couldn't be admitted, so it was cancelled.",
              failureCode: RUN_FAILED,
            },
      );
      return kept;
    }
    const session = await deps.session(firing.userId, firing.id);
    // The person can't start runs now: tried again until it gives up, which
    // cancels the run if nothing admitted it.
    if (session === null)
      return retryLater(
        firing,
        new Error("The schedule's person can't start cloud workflows now."),
      );
    try {
      const executionId = await deps.start(session, request);
      await store.settle(firing, { status: 'launched', executionId });
      return true;
    } catch (error) {
      // Refused now too (the flag, a kill switch): the run may still lack
      // its admission, so it is tried again until it gives up.
      return retryLater(firing, error);
    }
  }

  /** Decides and starts one claimed firing; true when it started its run. */
  async function launch(firing: CloudScheduleFiring): Promise<boolean> {
    const settle = async (
      change: CloudScheduleFiringChange,
    ): Promise<false> => {
      await store.settle(firing, change);
      return false;
    };
    const launch = firing.launch;
    if (launch === null)
      return settle(
        stop(
          'refused',
          null,
          'This firing has nothing to start.',
          'core.initiatedWork.run.invalidated',
        ),
      );
    // A run an earlier attempt's start recorded is this firing's, whatever
    // the gates say now: the start it kept is sent again, which answers the
    // run and admits it if its admission was lost.
    const recorded = await store.recordedRunOf(firing.id);
    // One this firing already gave up on and cancelled: it ends so again.
    if (recorded?.abandoned === true)
      return settle({
        status: 'failed',
        gate: null,
        message:
          "The schedule's run couldn't be admitted, so it was cancelled.",
        failureCode: RUN_FAILED,
      });
    if (recorded !== null) return resume(firing, recorded.executionId);
    const current = await store.current(firing.scheduleId);
    if (current === null)
      return settle(
        stop(
          'skipped',
          'pause',
          'The schedule was deleted before its run started.',
        ),
      );
    if (!current.enabled)
      return settle(
        stop(
          'skipped',
          'pause',
          'The schedule was turned off before its run started.',
        ),
      );
    if (launch.runCondition !== null)
      return settle(
        stop(
          'refused',
          'commandGate',
          "If commands don't run in the cloud yet. Remove this schedule's If command, or run it on this computer.",
        ),
      );
    const session = await deps.session(firing.userId, firing.id);
    const context = runOwnerContext(launch.runOwner);
    if (
      session === null ||
      context === null ||
      !decideRunOwnerMembership(context, cloudRunAccountOf(session)).allow
    )
      return settle(
        stop(
          'refused',
          'owner',
          "The schedule's person can't start cloud workflows for its owner.",
        ),
      );
    const own = cloudScheduleStartKey(firing.id);
    if (
      (await store.activeRunKeys(firing.scheduleId)).some((key) => key !== own)
    )
      // As on desktop: a slot that comes while the last run is still active
      // is skipped, never queued behind it.
      return settle(
        stop('skipped', 'busyTarget', 'The previous run is still active.'),
      );
    const { workflow } = launch;
    // Only a worktree this firing created is its to clean up.
    const createdProjectId =
      launch.destination.kind === 'new_worktree'
        ? launch.destination.workspaceId
        : null;
    let created: string | null = firing.worktreeId;
    // The worktree another worker's create for this firing makes or made:
    // its keyed id. Recorded whenever an earlier claim of this firing could
    // have reached placement (it was retried, or is older than a launch
    // lease, so a lapsed claim may still be running) or that create holds
    // its claim or its worktree exists. A first-claim skip with nothing made
    // leaves no intent, so recurring skips don't crowd the sweep.
    const createdElsewhere = async (
      projectId: string,
    ): Promise<string | null> => {
      const key = cloudScheduleWorktreeKey(firing.id);
      const id = await destinations.worktreeIdFor(session, key);
      if (
        firing.attempts > 0 ||
        deps.now().getTime() - firing.createdAt.getTime() >
          CLOUD_SCHEDULE_LAUNCH_LEASE_MS
      )
        return id;
      if (await store.worktreeCreateInFlight(session.principalId, key))
        return id;
      return (await destinations.worktree(session, projectId, id)) === null
        ? null
        : id;
    };
    const skipUnapproved = async (): Promise<boolean> => {
      // The cleanup intent: the worktree this firing made, or the one its
      // keyed create makes, should another worker's still be in flight.
      const worktreeId =
        createdProjectId === null
          ? null
          : (created ?? (await createdElsewhere(createdProjectId)));
      const outcome = await store.settleUnapproved(firing, {
        message: CLOUD_SCHEDULE_UNAPPROVED_WORKFLOW_MESSAGE,
        failureCode: CLOUD_SCHEDULE_UNAPPROVED_WORKFLOW,
        ...(worktreeId === null ? {} : { worktreeId }),
      });
      // A run this firing's start recorded meanwhile won it: decided from
      // that run, as a retried attempt is.
      if (outcome === 'run') {
        const run = await store.recordedRunOf(firing.id);
        if (run === null) return false;
        if (run.abandoned)
          return settle({
            status: 'failed',
            gate: null,
            message:
              "The schedule's run couldn't be admitted, so it was cancelled.",
            failureCode: RUN_FAILED,
          });
        return resume(firing, run.executionId);
      }
      // The budgeted sweep archives the worktree, never this drain, so a
      // slow archive can't hold back the next tick. A worker whose claim was
      // taken over needs no cleanup of its own: its worktree has the id the
      // skip recorded, derived from the firing's key.
      return false;
    };
    if (workflow.kind === 'snapshot' && workflow.packageDigest !== null)
      return settle(
        stop(
          'refused',
          null,
          "This workflow runs with a package, which cloud schedules can't run yet.",
          'core.pipeline.sourceUnavailable',
        ),
      );
    const definitionId =
      workflow.kind === 'definition'
        ? workflow.definitionId
        : workflowSnapshotDefinitionId({
            userExternalId: session.user.externalId,
            sourcePipelineId: launch.sourcePipelineId,
            contentHash: workflow.contentHash,
          });
    // The start's checks decide a firing change that is settled after the try
    // below, so a failed settle leaves the drain (the claim lease retries the
    // firing) instead of spending a launch attempt.
    const decideStart = async (): Promise<
      boolean | CloudScheduleFiringChange
    > => {
      const facts = await deps.workflowFacts(session, {
        definitionId,
        owner: launch.runOwner,
      });
      // A live share's content no person on this side approved (CAN-5782);
      // checked before placement, so a refused slot sets up no worktree. On
      // a retried poll it may already have one, which the skip cleans up.
      if (workflow.kind === 'definition' && facts?.workflowOnly === true)
        return skipUnapproved();
      if (facts?.orchestrator === true)
        return stop(
          'refused',
          'executionContext',
          'This workflow uses the Orchestrator, which only runs in the desktop app.',
          'core.pipeline.cloudRunRefused',
        );
      const placement = await placementOf(session, firing, launch, facts);
      if ('status' in placement) return placement;
      if (placement.kind === 'wait') created = placement.worktreeId;
      else if (placement.place?.worktreeId !== undefined)
        created = placement.place.worktreeId;
      if (placement.kind === 'wait') {
        if (
          deps.now().getTime() - firing.createdAt.getTime() >
          CLOUD_SCHEDULE_WORKTREE_WAIT_MS
        )
          return stop(
            'refused',
            'executionContext',
            "The schedule's worktree wasn't ready in time.",
            TARGET_UNAVAILABLE,
          );
        return {
          status: 'waiting',
          attempts: firing.attempts,
          nextAttemptAt: new Date(
            deps.now().getTime() + CLOUD_SCHEDULE_WORKTREE_POLL_MS,
          ),
          message: "Waiting for the schedule's worktree to be ready.",
          worktreeId: placement.worktreeId,
        };
      }
      const request: CloudRunStartRequest = {
        definitionId,
        owner: launch.runOwner,
        inputs: { ...launch.inputs },
        origin: {
          kind: 'automation',
          sourceId: launch.scheduleId,
          occurrenceKey: launch.slot.key,
        },
        scheduleId: launch.scheduleId,
        ...(placement.place === undefined ? {} : { place: placement.place }),
        idempotencyKey: own,
      };
      // Another drain took the claim over: it decides.
      if (!(await store.prepareStart(firing, request))) return false;
      const executionId = await deps.start(session, request);
      await store.settle(firing, { status: 'launched', executionId });
      return true;
    };
    let settlement: CloudScheduleFiringChange;
    try {
      const decided = await decideStart();
      if (typeof decided === 'boolean') return decided;
      settlement = decided;
    } catch (error) {
      // The run service refused it at admission: the share became
      // `workflow`-only after the check above.
      if (
        error instanceof WebCoreError &&
        error.payload.code === CLOUD_SCHEDULE_UNAPPROVED_WORKFLOW
      )
        return skipUnapproved();
      if (error instanceof CloudScheduleRefusal)
        return settle(
          stop('refused', 'executionContext', error.message, error.code),
        );
      // The schedule moved to another workflow before this slot was
      // recorded, and its pinned snapshot went with the change: the next
      // slot runs the new one.
      if (
        error instanceof WebCoreError &&
        error.payload.code === 'core.pipeline.definitionNotFound' &&
        workflow.kind === 'snapshot' &&
        current.revision !== launch.revision
      )
        return settle(
          stop(
            'skipped',
            'pause',
            "The schedule's workflow changed before this slot's run started.",
          ),
        );
      if (error instanceof WebCoreError && error.payload.retry.kind === 'never')
        return settle(
          stop(
            'refused',
            null,
            error.payload.message,
            error.payload.code ?? RUN_FAILED,
          ),
        );
      return retryLater(firing, error);
    }
    return settle(settlement);
  }

  return {
    async tick() {
      const now = deps.now();
      const claims = await store.claimDue({
        now,
        leaseOwner: deps.leaseOwner,
        leaseUntil: new Date(now.getTime() + CLOUD_SCHEDULE_LEASE_MS),
        limit: CLOUD_SCHEDULE_TICK_MAX,
      });
      // One flag read per person per tick.
      const flags = new Map<number, Promise<boolean>>();
      const enabled = (userId: number): Promise<boolean> => {
        let flag = flags.get(userId);
        if (flag === undefined) {
          flag = deps.enabled(userId);
          flags.set(userId, flag);
        }
        return flag;
      };
      let fired = 0;
      for (const claim of claims) {
        try {
          if (await fireClaim(claim, now, enabled)) fired += 1;
        } catch (error) {
          // One schedule's failure never holds back the others; its lease
          // lapses and the next tick tries it again.
          log('cloud_schedule.tick_failed', {
            scheduleId: claim.scheduleId,
            error: errorMessage(error),
          });
          await store.release(claim).catch(() => undefined);
        }
      }
      return fired;
    },

    async drain() {
      const now = deps.now();
      const claimed = await store.claimFirings({
        now,
        leaseUntil: new Date(now.getTime() + CLOUD_SCHEDULE_LAUNCH_LEASE_MS),
        limit: CLOUD_SCHEDULE_DRAIN_MAX,
      });
      let launched = 0;
      for (const firing of claimed) {
        try {
          if (await launch(firing)) launched += 1;
          await settleRunIfDone(firing.operationId);
        } catch (error) {
          log('cloud_schedule.drain_failed', {
            firingId: firing.id,
            error: errorMessage(error),
          });
        }
      }
      return launched;
    },

    async sweep() {
      let changed = await store.restoreOrphans(
        new Date(deps.now().getTime() - CLOUD_SCHEDULE_ORPHAN_GRACE_MS),
        CLOUD_SCHEDULE_SWEEP_MAX,
      );
      for (const operationId of await store.unsettledRuns(
        CLOUD_SCHEDULE_SWEEP_MAX,
      )) {
        try {
          await settleRunIfDone(operationId);
          changed += 1;
        } catch (error) {
          log('cloud_schedule.settle_failed', {
            operationId,
            error: errorMessage(error),
          });
        }
      }
      // Worktrees unapproved firings created and couldn't remove then: the
      // due ones, a few per sweep within a time budget, so cleanup never
      // holds back the next tick.
      const budgetEnds =
        deps.now().getTime() + CLOUD_SCHEDULE_CLEANUP_BUDGET_MS;
      for (const pending of await store.pendingWorktreeCleanups(
        deps.now(),
        CLOUD_SCHEDULE_CLEANUP_MAX,
      )) {
        if (deps.now().getTime() > budgetEnds) break;
        const destination = pending.launch?.destination;
        if (pending.worktreeId === null) continue;
        if (destination?.kind !== 'new_worktree') {
          await store.finishWorktreeCleanup(pending.id, pending.worktreeId);
          continue;
        }
        const session = await deps.session(pending.userId, pending.id);
        if (session === null) {
          // Its person can't act now: tried again later, like any other.
          const attempts = pending.attempts + 1;
          await store.deferWorktreeCleanup(pending.id, pending.worktreeId, {
            attempts,
            nextAttemptAt: cleanupRetryAt(attempts),
          });
          continue;
        }
        if (
          await cleanUpWorktree(
            pending,
            session,
            destination.workspaceId,
            pending.worktreeId,
          )
        )
          changed += 1;
      }
      return (
        changed +
        (await store.sweepExpired(deps.now(), CLOUD_SCHEDULE_SWEEP_MAX))
      );
    },
  };
}

/** The operation kind a schedule firing is recorded as. */
export const CLOUD_SCHEDULE_RUN_KIND = CORE_INITIATED_WORK_RUN_KIND;
