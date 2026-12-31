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

export const CLOUD_SCHEDULE_CALLER = 'cloud-schedules';
export const CLOUD_SCHEDULE_TICK_INTERVAL_MS = 20_000;
export const CLOUD_SCHEDULE_LEASE_MS = 60_000;
export const CLOUD_SCHEDULE_ARM_GRACE_MS = 2 * 60_000;
export const CLOUD_SCHEDULE_TICK_MAX = 100;
export const CLOUD_SCHEDULE_LAUNCH_LEASE_MS = 2 * 60_000;
export const CLOUD_SCHEDULE_LAUNCH_ATTEMPTS_MAX = 8;
export const CLOUD_SCHEDULE_DRAIN_MAX = 100;
export const CLOUD_SCHEDULE_WORKTREE_POLL_MS = 15_000;
export const CLOUD_SCHEDULE_WORKTREE_WAIT_MS = 30 * 60_000;
export const CLOUD_SCHEDULE_ORPHAN_GRACE_MS = 2 * 60_000;
export const CLOUD_SCHEDULE_CLEANUP_MAX = 20;
export const CLOUD_SCHEDULE_CLEANUP_BUDGET_MS = 10_000;
export const CLOUD_SCHEDULE_CLEANUP_ATTEMPTS_MAX = 24;
export const CLOUD_SCHEDULE_CLEANUP_STUCK_RETRY_MS = 7 * 24 * 60 * 60_000;
export const CLOUD_SCHEDULE_SWEEP_MAX = 200;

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
  readonly firedThrough: Date | null;
  readonly leaseOwner: string;
}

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

export interface CloudScheduleFiring {
  readonly id: string;
  readonly operationId: string;
  readonly scheduleId: string;
  readonly userId: number;
  readonly slotKey: string;
  readonly status: CloudScheduleFiringStatus;
  readonly launch: CloudScheduleLaunch | null;
  readonly worktreeId: string | null;
  readonly executionId: string | null;
  readonly startRequest: CloudRunStartRequest | null;
  readonly gate: InitiatedWorkGate | null;
  readonly attempts: number;
  readonly nextAttemptAt: Date | null;
  readonly leaseExpiresAt: Date | null;
  readonly claimToken: string | null;
  readonly message: string | null;
  readonly failureCode: string | null;
  readonly createdAt: Date;
}

export type CloudScheduleFiringChange =
  | { readonly status: 'launched'; readonly executionId: string }
  | {
      readonly status: 'skipped' | 'refused' | 'failed';
      readonly gate: InitiatedWorkGate | null;
      readonly message: string;
      readonly failureCode: string | null;
      readonly worktreeId?: string;
    }
  | {
      readonly status: 'waiting';
      readonly attempts: number;
      readonly nextAttemptAt: Date;
      readonly message: string;
      readonly worktreeId?: string;
    };

export interface CloudScheduleUnapprovedSkip {
  readonly message: string;
  readonly failureCode: string;
  readonly worktreeId?: string;
}

export interface CloudScheduleCurrent {
  readonly enabled: boolean;
  readonly revision: number;
}

export interface CloudScheduleStore {
  claimDue(input: {
    readonly now: Date;
    readonly leaseOwner: string;
    readonly leaseUntil: Date;
    readonly limit: number;
  }): Promise<CloudScheduleClaim[]>;
  arm(
    claim: CloudScheduleClaim,
    slot: PipelineScheduleSlot | null,
  ): Promise<boolean>;
  recordFiring(input: {
    readonly receiptKey: string;
    readonly launch: CloudScheduleLaunch;
    readonly userId: number;
    readonly owner: OperationOwner;
    readonly origin: OperationOrigin;
    readonly now: Date;
  }): Promise<{ readonly operationId: string; readonly created: boolean }>;
  advance(
    claim: CloudScheduleClaim,
    fired: PipelineScheduleSlot,
    next: PipelineScheduleSlot | null,
    now: Date,
  ): Promise<boolean>;
  release(claim: CloudScheduleClaim): Promise<void>;
  current(scheduleId: string): Promise<CloudScheduleCurrent | null>;
  claimFirings(input: {
    readonly now: Date;
    readonly leaseUntil: Date;
    readonly limit: number;
  }): Promise<CloudScheduleFiring[]>;
  prepareStart(
    firing: Pick<CloudScheduleFiring, 'id' | 'claimToken'>,
    request: CloudRunStartRequest,
  ): Promise<boolean>;
  settle(
    firing: Pick<CloudScheduleFiring, 'id' | 'claimToken'>,
    change: CloudScheduleFiringChange,
  ): Promise<boolean>;
  activeRunKeys(scheduleId: string): Promise<(string | null)[]>;
  recordedRunOf(firingId: string): Promise<{
    readonly executionId: string;
    readonly abandoned: boolean;
  } | null>;
  firingOf(operationId: string): Promise<CloudScheduleFiring | null>;
  completeRun(input: {
    readonly operationId: string;
    readonly record: InitiatedWorkRunRecord;
    readonly failure: OperationFailure | null;
    readonly now: Date;
  }): Promise<void>;
  unsettledRuns(limit: number): Promise<string[]>;
  restoreOrphans(cutoff: Date, limit: number): Promise<number>;
  sweepExpired(now: Date, limit: number): Promise<number>;
  settleUnapproved(
    firing: Pick<CloudScheduleFiring, 'id' | 'claimToken'>,
    change: CloudScheduleUnapprovedSkip,
  ): Promise<'settled' | 'run' | 'lost'>;
  worktreeCreateInFlight(principalId: string, key: string): Promise<boolean>;
  pendingWorktreeCleanups(
    now: Date,
    limit: number,
  ): Promise<CloudScheduleFiring[]>;
  deferWorktreeCleanup(
    firingId: string,
    worktreeId: string,
    retry: { readonly attempts: number; readonly nextAttemptAt: Date },
  ): Promise<void>;
  finishWorktreeCleanup(firingId: string, worktreeId: string): Promise<void>;
}

export interface CloudScheduleProject {
  readonly kind: 'repository' | 'cowork';
}

export interface CloudScheduleDestinations {
  project(
    session: WebCoreSession,
    runOwner: string,
    projectId: string,
  ): Promise<CloudScheduleProject | null>;
  worktree(
    session: WebCoreSession,
    projectId: string,
    worktreeId: string,
  ): Promise<{
    readonly state: 'pending' | 'ready' | 'failed';
    readonly setup: 'pending' | 'succeeded' | 'failed';
  } | null>;
  task(
    session: WebCoreSession,
    projectId: string,
    taskId: string,
  ): Promise<boolean>;
  createWorktree(
    session: WebCoreSession,
    create: {
      readonly projectId: string;
      readonly key: string;
      readonly baseWorktreeId?: string;
    },
  ): Promise<string>;
  worktreeIdFor(session: WebCoreSession, key: string): Promise<string>;
  removeWorktree(
    session: WebCoreSession,
    projectId: string,
    worktreeId: string,
  ): Promise<'removed' | 'absent' | 'pending'>;
}

export interface CloudScheduleWorkflowFacts {
  readonly scopes: readonly PipelineExecutionScope[];
  readonly orchestrator: boolean;
  readonly workflowOnly: boolean;
}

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
  enabled(userId: number): Promise<boolean>;
  session(userId: number, firingId: string): Promise<WebCoreSession | null>;
  operationOwner(
    userId: number,
    runOwner: string,
  ): Promise<OperationOwner | null>;
  readonly destinations: CloudScheduleDestinations;
  workflowFacts(
    session: WebCoreSession,
    input: { readonly definitionId: string; readonly owner: string },
  ): Promise<CloudScheduleWorkflowFacts | null>;
  start(
    session: WebCoreSession,
    request: CloudRunStartRequest,
  ): Promise<string>;
  abandonRun(executionId: string): Promise<'cancelled' | 'kept'>;
  readonly leaseOwner: string;
  now(): Date;
  log?(event: string, data: Record<string, unknown>): void;
}

export interface CloudSchedules {
  tick(): Promise<number>;
  drain(): Promise<number>;
  sweep(): Promise<number>;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function cloudScheduleReceiptKey(
  scheduleId: string,
  slotKey: string,
): string {
  return `cloud-schedule:${sha256(
    JSON.stringify([scheduleId.toLowerCase(), slotKey]),
  )}`;
}

export function cloudScheduleStartKey(firingId: string): string {
  return `cloud-schedule:${firingId}`;
}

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

type Placement =
  | { readonly kind: 'place'; readonly place?: CloudRunStartRequest['place'] }
  | { readonly kind: 'wait'; readonly worktreeId: string };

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

export function cloudScheduleWorkflowFactsOf(
  document: string,
): CloudScheduleWorkflowFacts | null {
  let pipeline: ReturnType<typeof parsePipelineText>;
  try {
    pipeline = parsePipelineText(document);
  } catch {
    const raw = rawDeclaredTriggerTypes(document);
    return raw !== null && declaresWorkflowOnly(raw)
      ? { scopes: [], orchestrator: false, workflowOnly: true }
      : null;
  }
  const workflowOnly = declaresWorkflowOnly(getTriggerTypes(pipeline.on));
  try {
    const scopes = normalizePipelineScopes(pipeline.scope, 'scope');
    const orchestrator = preflightCloudRun(pipeline, {
      scope: 'worktree',
    }).some((refusal) => refusal.reason === 'orchestrator');
    return { scopes, orchestrator, workflowOnly };
  } catch {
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
      const after = new Date(
        Math.max(
          claim.updatedAt.getTime(),
          now.getTime() - CLOUD_SCHEDULE_ARM_GRACE_MS,
          claim.firedThrough?.getTime() ?? 0,
        ),
      );
      slot = nextScheduleSlot(claim.trigger, after);
      if (slot !== null && slot.key === claim.lastFiredSlot)
        slot = nextScheduleSlot(claim.trigger, slot.at);
      if (!(await store.arm(claim, slot))) return false;
    }
    if (slot === null || slot.at.getTime() > now.getTime()) {
      await store.release(claim);
      return false;
    }
    const following = nextScheduleSlot(claim.trigger, slot.at);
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
      log('cloud_schedule.disabled', { scheduleId: claim.scheduleId });
    }
    if (!(await store.advance(claim, slot, next, now)))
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
    const project = UUID.test(workspaceId)
      ? await destinations.project(session, launch.runOwner, workspaceId)
      : null;
    if (project === null)
      return refuseTarget(
        "This schedule's project isn't a cloud project of its owner. Choose a cloud project for it.",
      );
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
        if (
          destination.baseWorktreeId !== undefined &&
          !UUID.test(destination.baseWorktreeId)
        )
          return refuseTarget(
            "This schedule's base task isn't a cloud task. Choose a cloud task for it.",
          );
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
        if (worktree.state === 'pending' || worktree.setup === 'pending')
          return { kind: 'wait', worktreeId };
        return { kind: 'place', place: { projectId: workspaceId, worktreeId } };
      }
    }
  }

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
    const later = async (reason: string): Promise<false> => {
      const attempts = firing.attempts + 1;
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

  async function resume(
    firing: CloudScheduleFiring,
    recorded: string,
  ): Promise<boolean> {
    const request = firing.startRequest;
    if (request === null) {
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
      return retryLater(firing, error);
    }
  }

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
    const recorded = await store.recordedRunOf(firing.id);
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
      return settle(
        stop('skipped', 'busyTarget', 'The previous run is still active.'),
      );
    const { workflow } = launch;
    const createdProjectId =
      launch.destination.kind === 'new_worktree'
        ? launch.destination.workspaceId
        : null;
    let created: string | null = firing.worktreeId;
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
      const worktreeId =
        createdProjectId === null
          ? null
          : (created ?? (await createdElsewhere(createdProjectId)));
      const outcome = await store.settleUnapproved(firing, {
        message: CLOUD_SCHEDULE_UNAPPROVED_WORKFLOW_MESSAGE,
        failureCode: CLOUD_SCHEDULE_UNAPPROVED_WORKFLOW,
        ...(worktreeId === null ? {} : { worktreeId }),
      });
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
    const decideStart = async (): Promise<
      boolean | CloudScheduleFiringChange
    > => {
      const facts = await deps.workflowFacts(session, {
        definitionId,
        owner: launch.runOwner,
      });
      if (workflow.kind === 'definition' && facts?.workflowOnly === true)
        return skipUnapproved();
      if (facts?.orchestrator === true)
        return stop(
          'refused',
          'executionContext',
          'This workflow uses a Bot, and Bots only run in the desktop app.',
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
      if (
        error instanceof WebCoreError &&
        error.payload.code === CLOUD_SCHEDULE_UNAPPROVED_WORKFLOW
      )
        return skipUnapproved();
      if (error instanceof CloudScheduleRefusal)
        return settle(
          stop('refused', 'executionContext', error.message, error.code),
        );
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

export const CLOUD_SCHEDULE_RUN_KIND = CORE_INITIATED_WORK_RUN_KIND;
