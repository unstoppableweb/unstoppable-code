// CAN-6914 (cloud pipelines CP-46): a cloud workflow schedule fires in the
// cloud with every desktop closed. Each slot records one
// `core.initiatedWork.run` per schedule and slot, so a second worker or a
// restart mid-tick records nothing new and starts nothing; the slot's start
// is frozen in a durable firing that starts its cloud run once, as the
// schedule's person for its owner, in the place its destination names; and
// slots are read in the schedule's IANA time zone, across daylight saving
// changes in both directions.

// The store and the run service are reached only through the ports below.
jest.mock('@/lib/prisma', () => ({ prisma: {} }));

import { createHash, randomUUID } from 'node:crypto';
import type {
  InitiatedWorkRunRecord,
  OperationFailure,
  OperationOrigin,
  OperationOwner,
  PipelineScheduleDestination,
  PipelineScheduleTrigger,
  PipelineScheduleWorkflow,
} from '@canopy/protocol/canopy-core';
import type { WebCoreSession } from '../connections';
import type { CloudRunStartRequest } from '../cloud-run-service';
import {
  parseWorkflowSnapshotDefinitionId,
  workflowSnapshotDefinitionId,
} from '../cloud-run-workflow-snapshot-ids';
import {
  CLOUD_SCHEDULE_ARM_GRACE_MS,
  CLOUD_SCHEDULE_LAUNCH_ATTEMPTS_MAX,
  CLOUD_SCHEDULE_LAUNCH_LEASE_MS,
  CLOUD_SCHEDULE_LEASE_MS,
  CLOUD_SCHEDULE_ORPHAN_GRACE_MS,
  CLOUD_SCHEDULE_WORKTREE_WAIT_MS,
  CloudScheduleRefusal,
  cloudScheduleReceiptKey,
  cloudScheduleStartKey,
  cloudScheduleWorkflowFactsOf,
  cloudScheduleWorktreeKey,
  createCloudSchedules,
  type CloudScheduleClaim,
  type CloudScheduleDeps,
  type CloudScheduleFiring,
  type CloudScheduleFiringChange,
  type CloudScheduleLaunch,
  type CloudScheduleStore,
} from '../cloud-schedules';
import { nextCronSlot, nextScheduleSlot } from '../pipeline-schedule-clock';
import { refuse } from '../operations';
import { CLOUD_SCHEDULE_UNAPPROVED_WORKFLOW } from '../cloud-schedule-approval';
import { webCoreTestSession } from './outcome';
import { runCloudScheduleLoop } from '../../../worker/cloud-run-supervisor-worker';

const ORG = '44444444-4444-4444-8444-444444444444';
const PROJECT = '33333333-3333-4333-8333-333333333333';
const COWORK = '66666666-6666-4666-8666-666666666666';
const WORKTREE = '11111111-1111-4111-8111-111111111111';
const BASE_WORKTREE = '22222222-2222-4222-8222-222222222222';

const FOLDER_WORKFLOW = `name: Tidy
scope: directory
on: dispatch
jobs:
  tidy:
    steps:
      - run: echo tidy
`;

const GLOBAL_WORKFLOW = `name: Digest
scope: global
on: dispatch
jobs:
  digest:
    steps:
      - run: echo digest
`;

const WORKTREE_WORKFLOW = `name: Review
scope: worktree
on: dispatch
jobs:
  review:
    steps:
      - run: echo review
`;

// A converted chat automation's own workflow (CAN-5479), as the converter
// writes a standalone prompt that starts a new task in a Cowork project.
const CHAT_AUTOMATION = `name: Morning standup
scope: global
on:
  dispatch:
    inputs:
      project_id: {}
      prompt: {}
jobs:
  chat:
    steps:
      - id: entry
        uses: builtin/create-project-entry
        with:
          project_id: \${{ inputs.project_id }}
      - id: send
        uses: builtin/send-agent-message
        with:
          project_id: \${{ inputs.project_id }}
          task_id: \${{ steps.entry.outputs.task_id }}
          message: \${{ inputs.prompt }}
          replace_empty_chat: 'true'
      - id: reply
        uses: builtin/wait-for-agent-reply
        with:
          project_id: \${{ inputs.project_id }}
          task_id: \${{ steps.entry.outputs.task_id }}
          chat_id: \${{ steps.send.outputs.chat_id }}
`;

// A converted Orchestrator automation's workflow: it starts a bot entry.
const ORCHESTRATOR_AUTOMATION = `name: Advisor check-in
scope: global
on:
  dispatch:
    inputs:
      bot_id: {}
jobs:
  chat:
    steps:
      - id: entry
        uses: builtin/create-bot-entry
        with:
          bot_id: \${{ inputs.bot_id }}
          title: Advisor check-in
`;

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** User 7, a member of `ORG`. */
function sessionOf(userId: number): WebCoreSession {
  const base = webCoreTestSession(userId);
  return {
    ...base,
    user: { ...base.user, organizationExternalIds: [ORG] },
  };
}

interface MemorySchedule {
  scheduleId: string;
  userId: number;
  revision: number;
  runOwner: string;
  name: string;
  sourcePipelineId: string;
  sourceRecordId: string;
  workflow: PipelineScheduleWorkflow;
  trigger: PipelineScheduleTrigger;
  runCondition: string | null;
  enabled: boolean;
  inputs: Record<string, string>;
  destination: PipelineScheduleDestination;
  updatedAt: Date;
  armedRevision: number | null;
  nextFireAt: Date | null;
  nextFireSlot: string | null;
  lastFiredSlot: string | null;
  firedThrough: Date | null;
  leaseOwner: string | null;
  leaseExpiresAt: Date | null;
}

interface MemoryOperation {
  operationId: string;
  receiptKey: string;
  userId: number;
  launch: CloudScheduleLaunch;
  owner: OperationOwner;
  origin: OperationOrigin;
  createdAt: Date;
  status: 'queued' | 'completed' | 'failed';
  record: InitiatedWorkRunRecord | null;
  failure: OperationFailure | null;
}

/** A firing as the memory store keeps it: written in place, as rows are. */
type MemoryFiring = {
  -readonly [K in keyof CloudScheduleFiring]: CloudScheduleFiring[K];
} & { launch: CloudScheduleLaunch };

/** The store, in memory, with the database's keys and leases. */
function memoryStore(clock: () => Date) {
  const schedules = new Map<string, MemorySchedule>();
  const operations = new Map<string, MemoryOperation>();
  const firings = new Map<string, MemoryFiring>();
  const runs = new Map<
    string,
    {
      id: string;
      scheduleId?: string;
      owner: string;
      active: boolean;
      admitted?: boolean;
      abandoned?: boolean;
    }
  >();
  const faults = { advance: 0, firingInsert: 0 };

  const claimOf = (row: MemorySchedule): CloudScheduleClaim => ({
    scheduleId: row.scheduleId,
    userId: row.userId,
    revision: row.revision,
    runOwner: row.runOwner,
    name: row.name,
    sourcePipelineId: row.sourcePipelineId,
    sourceRecordId: row.sourceRecordId,
    workflow: row.workflow,
    trigger: row.trigger,
    runCondition: row.runCondition,
    inputs: { ...row.inputs },
    destination: row.destination,
    updatedAt: row.updatedAt,
    armedRevision: row.armedRevision,
    nextFireAt: row.nextFireAt,
    nextFireSlot: row.nextFireSlot,
    lastFiredSlot: row.lastFiredSlot,
    firedThrough: row.firedThrough,
    leaseOwner: row.leaseOwner ?? '',
  });
  const holds = (claim: CloudScheduleClaim): MemorySchedule | null => {
    const row = schedules.get(claim.scheduleId);
    return row !== undefined &&
      row.revision === claim.revision &&
      row.leaseOwner === claim.leaseOwner
      ? row
      : null;
  };
  const toFiring = (firing: MemoryFiring): CloudScheduleFiring => ({
    ...firing,
  });
  const insertFiring = (operation: MemoryOperation): void => {
    if (
      [...firings.values()].some((f) => f.operationId === operation.operationId)
    )
      return;
    if (
      [...firings.values()].some(
        (f) =>
          f.scheduleId === operation.launch.scheduleId &&
          f.slotKey === operation.launch.slot.key,
      )
    )
      throw new Error('unique violation: schedule and slot');
    const id = randomUUID();
    firings.set(id, {
      id,
      operationId: operation.operationId,
      scheduleId: operation.launch.scheduleId,
      userId: operation.userId,
      slotKey: operation.launch.slot.key,
      status: 'waiting',
      launch: operation.launch,
      worktreeId: null,
      executionId: null,
      startRequest: null,
      gate: null,
      attempts: 0,
      nextAttemptAt: null,
      leaseExpiresAt: null,
      claimToken: null,
      message: null,
      failureCode: null,
      createdAt: clock(),
    });
  };

  const store: CloudScheduleStore = {
    async claimDue({ now, leaseOwner, leaseUntil, limit }) {
      const due = [...schedules.values()]
        .filter(
          (row) =>
            row.enabled &&
            (row.leaseExpiresAt === null ||
              row.leaseExpiresAt.getTime() <= now.getTime()) &&
            (row.armedRevision !== row.revision ||
              (row.nextFireAt !== null &&
                row.nextFireAt.getTime() <= now.getTime())),
        )
        .slice(0, limit);
      for (const row of due) {
        row.leaseOwner = leaseOwner;
        row.leaseExpiresAt = leaseUntil;
      }
      return due.map(claimOf);
    },
    async arm(claim, slot) {
      const row = holds(claim);
      if (row === null) return false;
      row.armedRevision = claim.revision;
      row.nextFireAt = slot?.at ?? null;
      row.nextFireSlot = slot?.key ?? null;
      return true;
    },
    async recordFiring({ receiptKey, launch, userId, owner, origin, now }) {
      // As the Prisma store: the slot counts as fired before its firing.
      const scheduled = schedules.get(launch.scheduleId);
      const at = new Date(launch.slot.at);
      if (
        scheduled !== undefined &&
        (scheduled.firedThrough === null ||
          scheduled.firedThrough.getTime() < at.getTime())
      )
        scheduled.firedThrough = at;
      const existing = [...operations.values()].find(
        (operation) => operation.receiptKey === receiptKey,
      );
      const operation = existing ?? {
        operationId: randomUUID(),
        receiptKey,
        userId,
        launch: structuredClone(launch),
        owner,
        origin,
        createdAt: now,
        status: 'queued' as const,
        record: null,
        failure: null,
      };
      operations.set(operation.operationId, operation);
      if (faults.firingInsert > 0) {
        faults.firingInsert -= 1;
        throw new Error('connection lost');
      }
      // A retry restores the first record's start.
      insertFiring(operation);
      return {
        operationId: operation.operationId,
        created: existing === undefined,
      };
    },
    async advance(claim, fired, next, now) {
      if (faults.advance > 0) {
        faults.advance -= 1;
        throw new Error('worker killed');
      }
      const row = holds(claim);
      if (row === null) return false;
      row.lastFiredSlot = fired.key;
      row.nextFireAt = next?.at ?? null;
      row.nextFireSlot = next?.key ?? null;
      row.leaseOwner = null;
      row.leaseExpiresAt = null;
      void now;
      return true;
    },
    async release(claim) {
      const row = schedules.get(claim.scheduleId);
      if (row?.leaseOwner === claim.leaseOwner) {
        row.leaseOwner = null;
        row.leaseExpiresAt = null;
      }
    },
    async current(scheduleId) {
      const row = schedules.get(scheduleId);
      return row === undefined
        ? null
        : { enabled: row.enabled, revision: row.revision };
    },
    async claimFirings({ now, leaseUntil, limit }) {
      const claimToken = randomUUID();
      const held = new Set(
        [...firings.values()]
          .filter(
            (firing) =>
              firing.status === 'launching' &&
              firing.leaseExpiresAt !== null &&
              firing.leaseExpiresAt.getTime() > now.getTime(),
          )
          .map((firing) => firing.scheduleId),
      );
      // At most one per schedule, its oldest, none of a held schedule.
      const taken = new Set<string>();
      const due = [...firings.values()]
        .filter(
          (firing) =>
            !held.has(firing.scheduleId) &&
            ((firing.status === 'waiting' &&
              (firing.nextAttemptAt === null ||
                firing.nextAttemptAt.getTime() <= now.getTime())) ||
              (firing.status === 'launching' &&
                firing.leaseExpiresAt !== null &&
                firing.leaseExpiresAt.getTime() <= now.getTime())),
        )
        .filter((firing) => {
          if (taken.has(firing.scheduleId)) return false;
          taken.add(firing.scheduleId);
          return true;
        })
        .slice(0, limit);
      for (const firing of due) {
        firing.status = 'launching';
        firing.leaseExpiresAt = leaseUntil;
        firing.claimToken = claimToken;
      }
      return due.map(toFiring);
    },
    async prepareStart(claimed, request) {
      const firing = firings.get(claimed.id);
      if (
        firing === undefined ||
        firing.status !== 'launching' ||
        firing.claimToken !== claimed.claimToken
      )
        return false;
      firing.startRequest = structuredClone(request);
      return true;
    },
    async settle(claimed, change: CloudScheduleFiringChange) {
      const firing = firings.get(claimed.id);
      if (
        firing === undefined ||
        firing.status !== 'launching' ||
        claimed.claimToken === null ||
        firing.claimToken !== claimed.claimToken
      )
        return false;
      firing.leaseExpiresAt = null;
      firing.claimToken = null;
      if (change.status === 'launched') {
        firing.status = 'launched';
        firing.executionId = change.executionId;
      } else if (change.status === 'waiting') {
        firing.status = 'waiting';
        firing.attempts = change.attempts;
        firing.nextAttemptAt = change.nextAttemptAt;
        firing.message = change.message;
        if (change.worktreeId !== undefined)
          firing.worktreeId = change.worktreeId;
      } else {
        firing.status = change.status;
        firing.gate = change.gate;
        firing.message = change.message;
        firing.failureCode = change.failureCode;
        if (change.worktreeId !== undefined)
          firing.worktreeId = change.worktreeId;
      }
      return true;
    },
    async activeRunKeys(scheduleId) {
      return [...runs.entries()]
        .filter(([, run]) => run.active && run.scheduleId === scheduleId)
        .map(([key]) => key);
    },
    async recordedRunOf(firingId) {
      const run = runs.get(cloudScheduleStartKey(firingId));
      return run === undefined
        ? null
        : { executionId: run.id, abandoned: run.abandoned === true };
    },
    async firingOf(operationId) {
      const firing = [...firings.values()].find(
        (f) => f.operationId === operationId,
      );
      return firing === undefined ? null : toFiring(firing);
    },
    async completeRun({ operationId, record, failure }) {
      const operation = operations.get(operationId);
      if (operation === undefined || operation.status !== 'queued') return;
      operation.status = failure === null ? 'completed' : 'failed';
      operation.record = record;
      operation.failure = failure;
    },
    async unsettledRuns(limit) {
      return [...operations.values()]
        .filter(
          (operation) =>
            operation.status === 'queued' &&
            [...firings.values()].some(
              (f) =>
                f.operationId === operation.operationId &&
                ['launched', 'skipped', 'refused', 'failed'].includes(f.status),
            ),
        )
        .slice(0, limit)
        .map((operation) => operation.operationId);
    },
    async restoreOrphans(cutoff, limit) {
      let restored = 0;
      for (const operation of operations.values()) {
        if (restored >= limit) break;
        if (
          operation.status !== 'queued' ||
          operation.createdAt.getTime() > cutoff.getTime() ||
          [...firings.values()].some(
            (f) => f.operationId === operation.operationId,
          )
        )
          continue;
        insertFiring(operation);
        restored += 1;
      }
      return restored;
    },
    async sweepExpired() {
      return 0;
    },
    async settleUnapproved(claimed, change) {
      const firing = firings.get(claimed.id);
      if (
        firing === undefined ||
        firing.status !== 'launching' ||
        claimed.claimToken === null ||
        firing.claimToken !== claimed.claimToken
      )
        return 'lost';
      if (runs.has(cloudScheduleStartKey(claimed.id))) return 'run';
      firing.leaseExpiresAt = null;
      firing.claimToken = null;
      firing.status = 'skipped';
      firing.gate = 'executionContext';
      firing.message = change.message;
      firing.failureCode = change.failureCode;
      firing.attempts = 0;
      firing.nextAttemptAt = null;
      if (change.worktreeId !== undefined)
        firing.worktreeId = change.worktreeId;
      return 'settled';
    },
    async worktreeCreateInFlight() {
      return false;
    },
    async pendingWorktreeCleanups(now, limit) {
      return [...firings.values()]
        .filter(
          (firing) =>
            firing.status === 'skipped' &&
            firing.failureCode === CLOUD_SCHEDULE_UNAPPROVED_WORKFLOW &&
            firing.worktreeId !== null &&
            (firing.nextAttemptAt === null ||
              firing.nextAttemptAt.getTime() <= now.getTime()),
        )
        .slice(0, limit)
        .map((firing) => structuredClone(firing));
    },
    async deferWorktreeCleanup(firingId, worktreeId, retry) {
      const firing = firings.get(firingId);
      if (
        firing?.status === 'skipped' &&
        firing.failureCode === CLOUD_SCHEDULE_UNAPPROVED_WORKFLOW &&
        firing.worktreeId === worktreeId
      ) {
        firing.attempts = retry.attempts;
        firing.nextAttemptAt = retry.nextAttemptAt;
      }
    },
    async finishWorktreeCleanup(firingId, worktreeId) {
      const firing = firings.get(firingId);
      if (
        firing?.status === 'skipped' &&
        firing.failureCode === CLOUD_SCHEDULE_UNAPPROVED_WORKFLOW &&
        firing.worktreeId === worktreeId
      )
        firing.worktreeId = null;
    },
  };
  return { store, schedules, operations, firings, runs, faults };
}

/** A keyed create's worktree id, known before the create (as the web core derives it). */
function worktreeIdOf(key: string): string {
  const hex = createHash('sha256').update(key).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function harness(
  options: {
    now?: Date;
    enabled?: boolean;
    startFails?: number;
    startRefuses?: boolean;
    leaseOwner?: string;
  } = {},
) {
  let now = options.now ?? new Date('2026-11-16T08:00:00.000Z');
  const clock = (): Date => now;
  const memory = memoryStore(clock);
  const documents = new Map<string, string>([
    ['curated:digest', GLOBAL_WORKFLOW],
    ['curated:review', WORKTREE_WORKFLOW],
    ['curated:tidy', FOLDER_WORKFLOW],
    ['curated:advisor', ORCHESTRATOR_AUTOMATION],
  ]);
  const snapshots = new Map<string, string>();
  const projects = new Map<
    string,
    { kind: 'repository' | 'cowork'; owner: string }
  >([
    [PROJECT, { kind: 'repository', owner: 'personal' }],
    [COWORK, { kind: 'cowork', owner: 'personal' }],
  ]);
  const worktrees = new Map<
    string,
    {
      projectId: string;
      state: 'pending' | 'ready' | 'failed';
      setup?: 'pending' | 'succeeded' | 'failed';
    }
  >([[WORKTREE, { projectId: PROJECT, state: 'ready' }]]);
  const coworkTasks = new Set<string>(['task-in-cowork']);
  const created = new Map<string, { worktreeId: string; base?: string }>();
  const starts: CloudRunStartRequest[] = [];
  const failures = {
    start: options.startFails ?? 0,
    admission: 0,
    refuse: false,
  };
  const sessionsDenied = new Set<number>();
  const deps: CloudScheduleDeps = {
    store: memory.store,
    enabled: async () => options.enabled ?? true,
    session: async (userId) =>
      sessionsDenied.has(userId) ? null : sessionOf(userId),
    operationOwner: async (userId, runOwner) =>
      runOwner === 'personal'
        ? { kind: 'principal', id: `user:u-${userId}` }
        : { kind: 'organization', id: runOwner.slice('org:'.length) },
    destinations: {
      async project(_session, runOwner, projectId) {
        const project = projects.get(projectId);
        return project === undefined || project.owner !== runOwner
          ? null
          : { kind: project.kind };
      },
      async worktree(_session, projectId, worktreeId) {
        const worktree = worktrees.get(worktreeId);
        return worktree === undefined || worktree.projectId !== projectId
          ? null
          : { state: worktree.state, setup: worktree.setup ?? 'succeeded' };
      },
      async task(_session, projectId, taskId) {
        return projectId === COWORK && coworkTasks.has(taskId);
      },
      async createWorktree(_session, { projectId, key, baseWorktreeId }) {
        if (projectId !== PROJECT)
          throw new CloudScheduleRefusal('Not a project.', 'not_found');
        const existing = created.get(key);
        if (existing !== undefined) return existing.worktreeId;
        const worktreeId = worktreeIdOf(key);
        created.set(key, {
          worktreeId,
          ...(baseWorktreeId === undefined ? {} : { base: baseWorktreeId }),
        });
        worktrees.set(worktreeId, {
          projectId,
          state: 'pending',
          setup: 'pending',
        });
        return worktreeId;
      },
      async worktreeIdFor(_session, key) {
        return worktreeIdOf(key);
      },
      async removeWorktree(_session, projectId, worktreeId) {
        const worktree = worktrees.get(worktreeId);
        if (worktree === undefined || worktree.projectId !== projectId)
          return 'absent';
        worktrees.delete(worktreeId);
        return 'removed';
      },
    },
    async workflowFacts(_session, { definitionId }) {
      const snapshot = parseWorkflowSnapshotDefinitionId(definitionId);
      const document =
        snapshot === null
          ? documents.get(definitionId)
          : snapshots.get(snapshot.contentHash);
      if (document === undefined)
        throw refuse('not_found', 'This workflow was not found.', {
          code: 'core.pipeline.definitionNotFound',
        });
      return cloudScheduleWorkflowFactsOf(document);
    },
    async start(_session, request) {
      if (failures.start > 0) {
        failures.start -= 1;
        throw new Error('core unavailable');
      }
      if (failures.refuse)
        throw refuse('capability_unavailable', 'Cloud runs are stopped.', {
          code: 'core.pipeline.cloudRunsStopped',
        });
      if (options.startRefuses)
        throw refuse('failed_precondition', "Some steps can't run.", {
          code: 'core.pipeline.cloudRunRefused',
        });
      starts.push(request);
      const existing = memory.runs.get(request.idempotencyKey);
      if (existing !== undefined) {
        // A keyed resend answers the run and admits it, as the run service
        // repairs a lost admission.
        existing.admitted = true;
        return existing.id;
      }
      const id = randomUUID();
      memory.runs.set(request.idempotencyKey, {
        id,
        ...(request.scheduleId === undefined
          ? {}
          : { scheduleId: request.scheduleId }),
        owner:
          request.owner === 'personal'
            ? `principal:user:u-7`
            : `organization:${request.owner.slice('org:'.length)}`,
        active: true,
        admitted: failures.admission === 0,
      });
      if (failures.admission > 0) {
        failures.admission -= 1;
        throw new Error('admission enqueue failed');
      }
      return id;
    },
    async abandonRun(executionId) {
      const run = [...memory.runs.values()].find((r) => r.id === executionId);
      if (run?.abandoned === true) return 'cancelled';
      if (run === undefined || run.admitted !== false) return 'kept';
      run.active = false;
      run.abandoned = true;
      return 'cancelled';
    },
    leaseOwner: options.leaseOwner ?? 'worker-a',
    now: clock,
  };
  const engine = createCloudSchedules(deps);
  return {
    ...memory,
    deps,
    engine,
    documents,
    snapshots,
    projects,
    worktrees,
    coworkTasks,
    created,
    starts,
    failures,
    sessionsDenied,
    at(iso: string) {
      now = new Date(iso);
    },
    advance(ms: number) {
      now = new Date(now.getTime() + ms);
    },
    now: clock,
    /** Another worker over the same store. */
    worker(leaseOwner: string) {
      return createCloudSchedules({ ...deps, leaseOwner });
    },
    add(overrides: Partial<MemorySchedule> = {}): MemorySchedule {
      const row: MemorySchedule = {
        scheduleId: randomUUID(),
        userId: 7,
        revision: 1,
        runOwner: 'personal',
        name: 'Morning digest',
        sourcePipelineId: 'pipeline-1',
        sourceRecordId: `record-${randomUUID()}`,
        workflow: {
          kind: 'definition',
          source: 'curated',
          definitionId: 'curated:digest',
        },
        trigger: {
          kind: 'cron',
          expression: '0 9 * * *',
          timeZone: 'Europe/Paris',
        },
        runCondition: null,
        enabled: true,
        inputs: { topic: 'news' },
        destination: { kind: 'global' },
        updatedAt: clock(),
        armedRevision: null,
        nextFireAt: null,
        nextFireSlot: null,
        lastFiredSlot: null,
        firedThrough: null,
        leaseOwner: null,
        leaseExpiresAt: null,
        ...overrides,
      };
      memory.schedules.set(row.scheduleId, row);
      return row;
    },
    /** One tick and drain of every worker given, then the drain's settle. */
    async pass(...workers: ReturnType<typeof createCloudSchedules>[]) {
      const all = workers.length === 0 ? [engine] : workers;
      let fired = 0;
      for (const worker of all) fired += await worker.tick();
      for (const worker of all) await worker.drain();
      return fired;
    },
  };
}

function firingOf(h: ReturnType<typeof harness>, scheduleId: string) {
  return [...h.firings.values()].filter((f) => f.scheduleId === scheduleId);
}

function operationOf(
  h: ReturnType<typeof harness>,
  firing: { operationId: string },
) {
  const operation = h.operations.get(firing.operationId);
  if (operation === undefined) throw new Error('no operation');
  return operation;
}

describe('the schedule clock', () => {
  function slots(
    expression: string,
    timeZone: string,
    from: string,
    count: number,
  ) {
    const out: { key: string; at: string }[] = [];
    let after = new Date(from);
    for (let index = 0; index < count; index += 1) {
      const slot = nextCronSlot(expression, timeZone, after);
      if (slot === null) break;
      out.push({ key: slot.key, at: slot.at.toISOString() });
      after = slot.at;
    }
    return out;
  }

  it('reads slots in the IANA zone, as wall-clock minutes', () => {
    expect(
      slots('0 9 * * *', 'Europe/Paris', '2026-07-01T00:00:00Z', 2),
    ).toEqual([
      {
        key: 'cron:Europe/Paris:2026-07-01T09:00',
        at: '2026-07-01T07:00:00.000Z',
      },
      {
        key: 'cron:Europe/Paris:2026-07-02T09:00',
        at: '2026-07-02T07:00:00.000Z',
      },
    ]);
    expect(
      slots('45 23 * * *', 'Asia/Kolkata', '2026-06-01T00:00:00Z', 1),
    ).toEqual([
      {
        key: 'cron:Asia/Kolkata:2026-06-01T23:45',
        at: '2026-06-01T18:15:00.000Z',
      },
    ]);
  });

  it('never fires a minute the clocks skip going forward', () => {
    // New York skips 02:00-02:59 on 8 March 2026.
    expect(
      slots('30 2 * * *', 'America/New_York', '2026-03-06T12:00:00Z', 3).map(
        (s) => s.key,
      ),
    ).toEqual([
      'cron:America/New_York:2026-03-07T02:30',
      'cron:America/New_York:2026-03-09T02:30',
      'cron:America/New_York:2026-03-10T02:30',
    ]);
    // Paris skips 02:00-02:59 on 29 March 2026; 03:00 is the next hour.
    expect(
      slots('0 * * * *', 'Europe/Paris', '2026-03-29T00:30:00Z', 2),
    ).toEqual([
      {
        key: 'cron:Europe/Paris:2026-03-29T03:00',
        at: '2026-03-29T01:00:00.000Z',
      },
      {
        key: 'cron:Europe/Paris:2026-03-29T04:00',
        at: '2026-03-29T02:00:00.000Z',
      },
    ]);
  });

  it('fires a minute the clocks repeat going back once, at its first instant', () => {
    // New York repeats 01:00-01:59 on 1 November 2026 (EDT, then EST).
    expect(
      slots('*/30 1 * * *', 'America/New_York', '2026-11-01T04:00:00Z', 3),
    ).toEqual([
      {
        key: 'cron:America/New_York:2026-11-01T01:00',
        at: '2026-11-01T05:00:00.000Z',
      },
      {
        key: 'cron:America/New_York:2026-11-01T01:30',
        at: '2026-11-01T05:30:00.000Z',
      },
      {
        key: 'cron:America/New_York:2026-11-02T01:00',
        at: '2026-11-02T06:00:00.000Z',
      },
    ]);
    // From inside the repeated hour, its minutes already fired.
    expect(
      nextCronSlot(
        '30 1 * * *',
        'America/New_York',
        new Date('2026-11-01T06:10:00Z'),
      )?.key,
    ).toBe('cron:America/New_York:2026-11-02T01:30');
  });

  it("matches desktop's grammar: the day-of-month or day-of-week rule, Sunday as 7, leap days", () => {
    // Day 1 or a Monday, as POSIX cron reads two restricted day fields.
    expect(
      slots('0 9 1 * 1', 'UTC', '2026-06-01T00:00:00Z', 3).map((s) => s.at),
    ).toEqual([
      '2026-06-01T09:00:00.000Z',
      '2026-06-08T09:00:00.000Z',
      '2026-06-15T09:00:00.000Z',
    ]);
    expect(
      nextCronSlot(
        '0 9 * * 7',
        'UTC',
        new Date('2026-11-16T00:00:00Z'),
      )?.at.toISOString(),
    ).toBe('2026-11-22T09:00:00.000Z');
    expect(
      nextCronSlot(
        '0 0 29 2 *',
        'UTC',
        new Date('2026-01-01T00:00:00Z'),
      )?.at.toISOString(),
    ).toBe('2028-02-29T00:00:00.000Z');
    expect(nextCronSlot('not a cron', 'UTC', new Date())).toBeNull();
  });

  it('gives a one-time trigger one slot, only while it is ahead', () => {
    const trigger: PipelineScheduleTrigger = {
      kind: 'one_time',
      runAt: '2026-11-20T10:00:00.000Z',
      timeZone: 'Europe/Paris',
    };
    expect(nextScheduleSlot(trigger, new Date('2026-11-19T00:00:00Z'))).toEqual(
      {
        key: 'once:2026-11-20T10:00:00.000Z',
        at: new Date('2026-11-20T10:00:00.000Z'),
      },
    );
    expect(
      nextScheduleSlot(trigger, new Date('2026-11-20T10:00:00Z')),
    ).toBeNull();
  });
});

describe('firing', () => {
  it('records each slot as initiated work and starts its run as the schedule’s person, with every desktop closed', async () => {
    const h = harness({ now: new Date('2026-11-16T07:59:00.000Z') });
    const schedule = h.add({ updatedAt: new Date('2026-11-15T12:00:00.000Z') });
    // Armed for its next slot: 09:00 in Paris, 08:00 UTC.
    expect(await h.pass()).toBe(0);
    expect(schedule.nextFireSlot).toBe('cron:Europe/Paris:2026-11-16T09:00');
    expect(h.operations.size).toBe(0);

    h.at('2026-11-16T08:00:05.000Z');
    expect(await h.pass()).toBe(1);
    const [firing] = firingOf(h, schedule.scheduleId);
    if (firing === undefined) throw new Error('no firing');
    const operation = operationOf(h, firing);
    expect(operation.receiptKey).toBe(
      cloudScheduleReceiptKey(
        schedule.scheduleId,
        'cron:Europe/Paris:2026-11-16T09:00',
      ),
    );
    expect(operation.owner).toEqual({ kind: 'principal', id: 'user:u-7' });
    expect(operation.origin).toMatchObject({
      kind: 'automation',
      sourceId: schedule.scheduleId,
      occurrenceKey: 'cron:Europe/Paris:2026-11-16T09:00',
      context: {
        trigger: 'scheduled',
        timeZone: 'Europe/Paris',
        executionLocation: 'cloud',
      },
    });
    expect(h.starts).toEqual([
      {
        definitionId: 'curated:digest',
        owner: 'personal',
        inputs: { topic: 'news' },
        origin: {
          kind: 'automation',
          sourceId: schedule.scheduleId,
          occurrenceKey: 'cron:Europe/Paris:2026-11-16T09:00',
        },
        scheduleId: schedule.scheduleId,
        idempotencyKey: cloudScheduleStartKey(firing.id),
      },
    ]);
    expect(operation.status).toBe('completed');
    expect(operation.record).toMatchObject({
      disposition: 'ran',
      gates: [
        { gate: 'dedup', decision: 'passed' },
        { gate: 'pause', decision: 'passed' },
        { gate: 'owner', decision: 'passed' },
      ],
      artifacts: [{ kind: 'pipelineExecution', actionIndex: 0 }],
    });
    // On to tomorrow's slot.
    expect(schedule.nextFireSlot).toBe('cron:Europe/Paris:2026-11-17T09:00');
    expect(schedule.lastFiredSlot).toBe('cron:Europe/Paris:2026-11-16T09:00');
  });

  it('fires one slot once with several workers ticking at once', async () => {
    const h = harness({ now: new Date('2026-11-16T07:59:00.000Z') });
    const schedule = h.add({ updatedAt: new Date('2026-11-15T12:00:00.000Z') });
    const a = h.worker('worker-a');
    const b = h.worker('worker-b');
    await h.pass(a, b);
    h.at('2026-11-16T08:00:05.000Z');
    expect(await h.pass(a, b, a)).toBe(1);
    expect(firingOf(h, schedule.scheduleId)).toHaveLength(1);
    expect(h.starts).toHaveLength(1);
  });

  it('records a slot once when a worker dies mid-tick, and once more after the lease lapses', async () => {
    const h = harness({ now: new Date('2026-11-16T07:59:00.000Z') });
    const schedule = h.add({ updatedAt: new Date('2026-11-15T12:00:00.000Z') });
    await h.pass();
    h.at('2026-11-16T08:00:05.000Z');
    // The slot is recorded, then the worker dies before the schedule moves on.
    h.faults.advance = 1;
    await h.engine.tick();
    expect(schedule.lastFiredSlot).toBeNull();
    // Killed, it never released its lease.
    schedule.leaseOwner = 'worker-a';
    schedule.leaseExpiresAt = new Date(
      h.now().getTime() + CLOUD_SCHEDULE_LEASE_MS,
    );
    // Another worker waits out the lease, records the slot again, which
    // answers the first record, and starts it once.
    const b = h.worker('worker-b');
    expect(await h.pass(b)).toBe(0);
    h.advance(CLOUD_SCHEDULE_LEASE_MS);
    expect(await h.pass(b)).toBe(0);
    expect(h.operations.size).toBe(1);
    expect(firingOf(h, schedule.scheduleId)).toHaveLength(1);
    expect(h.starts).toHaveLength(1);
    expect(schedule.lastFiredSlot).toBe('cron:Europe/Paris:2026-11-16T09:00');
  });

  it('restores a firing a lost write left out, from its recorded start', async () => {
    const h = harness({ now: new Date('2026-11-16T07:59:00.000Z') });
    const schedule = h.add({ updatedAt: new Date('2026-11-15T12:00:00.000Z') });
    await h.pass();
    h.at('2026-11-16T08:00:05.000Z');
    h.faults.firingInsert = 1;
    await h.pass();
    expect(h.operations.size).toBe(1);
    expect(h.firings.size).toBe(0);
    // The schedule never moved on: the next tick restores it from the record.
    h.advance(CLOUD_SCHEDULE_LEASE_MS);
    await h.pass();
    expect(firingOf(h, schedule.scheduleId)).toHaveLength(1);
    expect(h.starts).toHaveLength(1);
    // A record whose schedule moved on in between is restored by the sweep.
    const lost = h.add({ updatedAt: new Date('2026-11-15T12:00:00.000Z') });
    h.at('2026-11-17T07:59:00.000Z');
    await h.pass();
    h.at('2026-11-17T08:00:05.000Z');
    h.faults.firingInsert = 1;
    await h.engine.tick();
    lost.revision += 1;
    lost.leaseOwner = null;
    lost.leaseExpiresAt = null;
    h.advance(CLOUD_SCHEDULE_ORPHAN_GRACE_MS);
    expect(await h.engine.sweep()).toBeGreaterThanOrEqual(1);
    expect(firingOf(h, lost.scheduleId)).toHaveLength(1);
  });

  it('fires a slot due just before it was armed, but never an old one', async () => {
    const h = harness({ now: new Date('2026-11-16T08:00:20.000Z') });
    // Saved ten seconds before its slot, armed twenty after it.
    const fresh = h.add({ updatedAt: new Date('2026-11-16T07:59:50.000Z') });
    // Saved days ago and never armed (as before the scheduler shipped).
    const old = h.add({
      updatedAt: new Date('2026-11-01T12:00:00.000Z'),
      trigger: { kind: 'cron', expression: '30 * * * *', timeZone: 'UTC' },
    });
    await h.pass();
    expect(firingOf(h, fresh.scheduleId)).toHaveLength(1);
    // Its 07:30 slot and every one before were never due here.
    expect(firingOf(h, old.scheduleId)).toHaveLength(0);
    expect(old.nextFireSlot).toBe('cron:UTC:2026-11-16T08:30');
    expect(CLOUD_SCHEDULE_ARM_GRACE_MS).toBeLessThanOrEqual(5 * 60_000);
  });

  it('catches up a slot missed while nothing ticked once, then moves past now', async () => {
    const h = harness({ now: new Date('2026-11-16T05:00:30.000Z') });
    const schedule = h.add({
      updatedAt: new Date('2026-11-16T04:59:00.000Z'),
      trigger: { kind: 'cron', expression: '0 * * * *', timeZone: 'UTC' },
    });
    await h.pass();
    expect(firingOf(h, schedule.scheduleId)).toHaveLength(1);
    // Every worker was down from 05:00 to 08:30.
    h.at('2026-11-16T08:30:00.000Z');
    await h.pass();
    const fired = firingOf(h, schedule.scheduleId);
    expect(fired.map((f) => f.slotKey)).toEqual([
      'cron:UTC:2026-11-16T05:00',
      'cron:UTC:2026-11-16T06:00',
    ]);
    expect(fired[1]?.launch.trigger).toBe('catch_up');
    expect(schedule.nextFireSlot).toBe('cron:UTC:2026-11-16T09:00');
  });

  it('fires a one-time schedule once, also when it is saved again', async () => {
    const h = harness({ now: new Date('2026-11-16T09:59:00.000Z') });
    const schedule = h.add({
      trigger: {
        kind: 'one_time',
        runAt: '2026-11-16T10:00:00.000Z',
        timeZone: 'Europe/Paris',
      },
      updatedAt: new Date('2026-11-16T09:00:00.000Z'),
    });
    await h.pass();
    h.at('2026-11-16T10:00:10.000Z');
    await h.pass();
    expect(firingOf(h, schedule.scheduleId)).toHaveLength(1);
    expect(schedule.nextFireAt).toBeNull();
    // Renamed after it fired: the same slot never fires again.
    schedule.revision += 1;
    schedule.updatedAt = new Date('2026-11-16T09:59:30.000Z');
    h.advance(60_000);
    await h.pass();
    expect(firingOf(h, schedule.scheduleId)).toHaveLength(1);
    expect(h.starts).toHaveLength(1);
  });

  it('fires across daylight saving changes in its own zone', async () => {
    const h = harness({ now: new Date('2026-11-01T04:58:00.000Z') });
    const schedule = h.add({
      updatedAt: new Date('2026-11-01T04:58:00.000Z'),
      trigger: {
        kind: 'cron',
        expression: '30 1 * * *',
        timeZone: 'America/New_York',
      },
    });
    // 01:30 EDT, then 01:30 EST an hour later: one slot.
    for (const at of [
      '2026-11-01T05:30:05.000Z',
      '2026-11-01T06:30:05.000Z',
      '2026-11-02T06:30:05.000Z',
    ]) {
      h.at(at);
      await h.pass();
    }
    expect(
      firingOf(h, schedule.scheduleId).map((f) => f.launch.slot.at),
    ).toEqual(['2026-11-01T05:30:00.000Z', '2026-11-02T06:30:00.000Z']);
  });

  it('records nothing while cloud workflows are off for the person, and moves on', async () => {
    const h = harness({
      now: new Date('2026-11-16T08:00:05.000Z'),
      enabled: false,
    });
    const schedule = h.add({ updatedAt: new Date('2026-11-16T07:59:00.000Z') });
    await h.pass();
    expect(h.operations.size).toBe(0);
    expect(schedule.nextFireSlot).toBe('cron:Europe/Paris:2026-11-17T09:00');
  });

  it('keeps several schedules of one workflow apart (CAN-6065)', async () => {
    const h = harness({ now: new Date('2026-11-16T08:00:05.000Z') });
    const morning = h.add({ updatedAt: new Date('2026-11-16T07:59:00.000Z') });
    const alsoMorning = h.add({
      updatedAt: new Date('2026-11-16T07:59:00.000Z'),
    });
    await h.pass();
    expect(firingOf(h, morning.scheduleId)).toHaveLength(1);
    expect(firingOf(h, alsoMorning.scheduleId)).toHaveLength(1);
    expect(new Set(h.starts.map((start) => start.scheduleId)).size).toBe(2);
  });
});

describe('a schedule that moves between a desktop and the cloud (CAN-6917)', () => {
  // Each case is one slot, 09:00 UTC, that may fire in only one place.
  const hourly = {
    kind: 'cron' as const,
    expression: '0 * * * *',
    timeZone: 'UTC',
  };

  it('never fires the slot a desktop whose clock runs ahead fired just before the move', async () => {
    // The desktop fired 09:00 by its clock, five seconds ahead of this one,
    // and the move reached the cloud at 08:59:57 here.
    const h = harness({ now: new Date('2026-11-16T08:59:58.000Z') });
    const moved = h.add({
      trigger: hourly,
      updatedAt: new Date('2026-11-16T08:59:57.000Z'),
      firedThrough: new Date('2026-11-16T09:00:00.000Z'),
    });
    await h.pass();
    h.at('2026-11-16T09:00:10.000Z');
    await h.pass();
    expect(firingOf(h, moved.scheduleId)).toHaveLength(0);
    expect(moved.nextFireSlot).toBe('cron:UTC:2026-11-16T10:00');
    // Its next slot fires here, once.
    h.at('2026-11-16T10:00:05.000Z');
    await h.pass(h.engine, h.worker('worker-b'));
    expect(firingOf(h, moved.scheduleId).map((f) => f.slotKey)).toEqual([
      'cron:UTC:2026-11-16T10:00',
    ]);
    expect(moved.firedThrough?.toISOString()).toBe('2026-11-16T10:00:00.000Z');
  });

  it('keeps that slot fired when the schedule is changed again right after the move', async () => {
    const h = harness({ now: new Date('2026-11-16T08:59:58.000Z') });
    const moved = h.add({
      trigger: hourly,
      updatedAt: new Date('2026-11-16T08:59:57.000Z'),
      firedThrough: new Date('2026-11-16T09:00:00.000Z'),
    });
    await h.pass();
    // Renamed at 08:59:59 here: the revision is armed again from its change.
    moved.revision += 1;
    moved.updatedAt = new Date('2026-11-16T08:59:59.000Z');
    h.at('2026-11-16T09:00:30.000Z');
    await h.pass();
    expect(firingOf(h, moved.scheduleId)).toHaveLength(0);
    expect(moved.nextFireSlot).toBe('cron:UTC:2026-11-16T10:00');
  });

  it('never fires a one-time schedule the desktop already fired', async () => {
    const h = harness({ now: new Date('2026-11-16T09:00:20.000Z') });
    const moved = h.add({
      trigger: {
        kind: 'one_time',
        runAt: '2026-11-16T09:00:00.000Z',
        timeZone: 'UTC',
      },
      updatedAt: new Date('2026-11-16T08:59:58.000Z'),
      firedThrough: new Date('2026-11-16T09:00:00.000Z'),
    });
    await h.pass();
    expect(firingOf(h, moved.scheduleId)).toHaveLength(0);
    expect(moved.nextFireAt).toBeNull();
  });

  it('counts a slot as fired before its firing exists, so a desktop taking it back fires after it', async () => {
    const h = harness({ now: new Date('2026-11-16T09:00:05.000Z') });
    const schedule = h.add({
      trigger: hourly,
      updatedAt: new Date('2026-11-16T08:30:00.000Z'),
      armedRevision: 1,
      nextFireAt: new Date('2026-11-16T09:00:00.000Z'),
      nextFireSlot: 'cron:UTC:2026-11-16T09:00',
    });
    // The tick dies between counting the slot and writing its firing.
    h.faults.firingInsert = 1;
    await h.pass();
    expect(h.firings.size).toBe(0);
    expect(schedule.firedThrough?.toISOString()).toBe(
      '2026-11-16T09:00:00.000Z',
    );
    // The lease lapses and another worker records the slot once.
    h.advance(CLOUD_SCHEDULE_LEASE_MS);
    await h.pass(h.worker('worker-b'));
    expect(firingOf(h, schedule.scheduleId)).toHaveLength(1);
    expect(schedule.firedThrough?.toISOString()).toBe(
      '2026-11-16T09:00:00.000Z',
    );
  });
});

describe('destinations', () => {
  async function fireWith(
    destination: PipelineScheduleDestination,
    setup: (h: ReturnType<typeof harness>) => void = () => undefined,
    overrides: Partial<MemorySchedule> = {},
  ) {
    const h = harness({ now: new Date('2026-11-16T08:00:05.000Z') });
    setup(h);
    const schedule = h.add({
      destination,
      updatedAt: new Date('2026-11-16T07:59:00.000Z'),
      ...overrides,
    });
    await h.pass();
    const [firing] = firingOf(h, schedule.scheduleId);
    if (firing === undefined) throw new Error('no firing');
    return { h, schedule, firing, operation: operationOf(h, firing) };
  }

  it('runs a global schedule nowhere in particular', async () => {
    const { h } = await fireWith({ kind: 'global' });
    expect(h.starts[0]?.place).toBeUndefined();
  });

  it("runs a project schedule in its cloud project's folder", async () => {
    const { h } = await fireWith(
      { kind: 'project', workspaceId: PROJECT },
      undefined,
      {
        workflow: {
          kind: 'definition',
          source: 'curated',
          definitionId: 'curated:tidy',
        },
      },
    );
    expect(h.starts[0]?.place).toEqual({ projectId: PROJECT });
  });

  it('runs a task schedule in its cloud worktree, or a Cowork task in its project', async () => {
    const worktree = await fireWith(
      { kind: 'task', workspaceId: PROJECT, taskId: WORKTREE },
      undefined,
      {
        workflow: {
          kind: 'definition',
          source: 'curated',
          definitionId: 'curated:review',
        },
      },
    );
    expect(worktree.h.starts[0]?.place).toEqual({
      projectId: PROJECT,
      worktreeId: WORKTREE,
    });
    const cowork = await fireWith(
      { kind: 'task', workspaceId: COWORK, taskId: 'task-in-cowork' },
      undefined,
      {
        workflow: {
          kind: 'definition',
          source: 'curated',
          definitionId: 'curated:tidy',
        },
      },
    );
    expect(cowork.h.starts[0]?.place).toEqual({ projectId: COWORK });
  });

  it('runs a new-worktree schedule in a worktree it creates once, when it is ready', async () => {
    const { h, firing } = await fireWith(
      {
        kind: 'new_worktree',
        workspaceId: PROJECT,
        baseWorktreeId: BASE_WORKTREE,
      },
      undefined,
      {
        workflow: {
          kind: 'definition',
          source: 'curated',
          definitionId: 'curated:review',
        },
      },
    );
    const made = h.created.get(cloudScheduleWorktreeKey(firing.id));
    expect(made).toMatchObject({ base: BASE_WORKTREE });
    expect(h.starts).toHaveLength(0);
    expect(h.firings.get(firing.id)).toMatchObject({
      status: 'waiting',
      worktreeId: made?.worktreeId,
    });
    // Still setting up: it waits, creating nothing more.
    h.advance(20_000);
    await h.pass();
    expect(h.created.size).toBe(1);
    expect(h.starts).toHaveLength(0);
    const worktree = h.worktrees.get(made?.worktreeId ?? '');
    if (worktree === undefined) throw new Error('no worktree');
    // Its checkout is ready, its setup commands still run: it still waits.
    worktree.state = 'ready';
    h.advance(20_000);
    await h.pass();
    expect(h.starts).toHaveLength(0);
    worktree.setup = 'succeeded';
    h.advance(20_000);
    await h.pass();
    expect(h.starts[0]?.place).toEqual({
      projectId: PROJECT,
      worktreeId: made?.worktreeId,
    });
    expect(h.created.size).toBe(1);
  });

  it('refuses a new worktree whose setup failed', async () => {
    const { h, firing, operation } = await fireWith(
      { kind: 'new_worktree', workspaceId: PROJECT },
      undefined,
      {
        workflow: {
          kind: 'definition',
          source: 'curated',
          definitionId: 'curated:review',
        },
      },
    );
    const made = h.created.get(cloudScheduleWorktreeKey(firing.id));
    const worktree = h.worktrees.get(made?.worktreeId ?? '');
    if (worktree === undefined) throw new Error('no worktree');
    worktree.state = 'ready';
    worktree.setup = 'failed';
    h.advance(20_000);
    await h.pass();
    expect(h.firings.get(firing.id)?.status).toBe('refused');
    expect(operation.failure?.code).toBe('core.pipeline.targetUnavailable');
    expect(h.starts).toHaveLength(0);
  });

  it('gives up on a new worktree that is never ready', async () => {
    const { h, firing, operation } = await fireWith(
      { kind: 'new_worktree', workspaceId: PROJECT },
      undefined,
      {
        workflow: {
          kind: 'definition',
          source: 'curated',
          definitionId: 'curated:review',
        },
      },
    );
    h.advance(CLOUD_SCHEDULE_WORKTREE_WAIT_MS + 60_000);
    await h.pass();
    expect(h.firings.get(firing.id)?.status).toBe('refused');
    expect(operation.failure?.code).toBe('core.pipeline.targetUnavailable');
  });

  it.each<[string, PipelineScheduleDestination, Partial<MemorySchedule>]>([
    [
      "a desktop's project, until the schedule names a cloud one",
      { kind: 'project', workspaceId: 'desktop-workspace-1' },
      {},
    ],
    [
      "another owner's project",
      { kind: 'project', workspaceId: PROJECT },
      { runOwner: `org:${ORG}` },
    ],
    [
      'one repository of a project',
      { kind: 'project', workspaceId: PROJECT, repoId: 'repo-1' },
      {},
    ],
    [
      'a new worktree in a Cowork project',
      { kind: 'new_worktree', workspaceId: COWORK },
      {},
    ],
    [
      "a new worktree based on a desktop's task",
      {
        kind: 'new_worktree',
        workspaceId: PROJECT,
        baseWorktreeId: 'desktop-task-1',
      },
      {
        workflow: {
          kind: 'definition',
          source: 'curated',
          definitionId: 'curated:review',
        },
      },
    ],
    [
      'a missing task',
      {
        kind: 'task',
        workspaceId: PROJECT,
        taskId: '99999999-9999-4999-8999-999999999999',
      },
      {},
    ],
    [
      'a workflow that declares no global scope, run with no project',
      { kind: 'global' },
      {
        workflow: {
          kind: 'definition',
          source: 'curated',
          definitionId: 'curated:review',
        },
      },
    ],
  ])('refuses %s', async (_name, destination, overrides) => {
    const { h, operation } = await fireWith(destination, undefined, overrides);
    expect(h.starts).toHaveLength(0);
    expect(operation.status).toBe('failed');
    expect(operation.failure?.code).toBe('core.pipeline.targetUnavailable');
    expect(operation.record?.gates).toContainEqual(
      expect.objectContaining({
        gate: 'executionContext',
        decision: 'refused',
      }),
    );
  });
});

describe('workflows', () => {
  it('runs a converted chat automation from its pinned snapshot', async () => {
    const h = harness({ now: new Date('2026-11-16T08:00:05.000Z') });
    const contentHash = sha256(CHAT_AUTOMATION);
    h.snapshots.set(contentHash, CHAT_AUTOMATION);
    const schedule = h.add({
      updatedAt: new Date('2026-11-16T07:59:00.000Z'),
      sourcePipelineId: 'owned-chat-automation-1',
      workflow: { kind: 'snapshot', contentHash, packageDigest: null },
      inputs: { project_id: COWORK, prompt: 'Summarize yesterday' },
    });
    await h.pass();
    expect(h.starts).toEqual([
      expect.objectContaining({
        definitionId: workflowSnapshotDefinitionId({
          userExternalId: 'u-7',
          sourcePipelineId: 'owned-chat-automation-1',
          contentHash,
        }),
        scheduleId: schedule.scheduleId,
        inputs: { project_id: COWORK, prompt: 'Summarize yesterday' },
      }),
    ]);
    expect(h.starts[0]?.place).toBeUndefined();
  });

  it.each<
    [string, PipelineScheduleWorkflow, (h: ReturnType<typeof harness>) => void]
  >([
    [
      'a shared or curated definition',
      {
        kind: 'definition',
        source: 'curated',
        definitionId: 'curated:advisor',
      },
      () => undefined,
    ],
    [
      'a snapshot',
      {
        kind: 'snapshot',
        contentHash: sha256(ORCHESTRATOR_AUTOMATION),
        packageDigest: null,
      },
      (h) =>
        h.snapshots.set(
          sha256(ORCHESTRATOR_AUTOMATION),
          ORCHESTRATOR_AUTOMATION,
        ),
    ],
  ])(
    'refuses a converted Orchestrator workflow as %s',
    async (_name, workflow, setup) => {
      const h = harness({ now: new Date('2026-11-16T08:00:05.000Z') });
      setup(h);
      const schedule = h.add({
        updatedAt: new Date('2026-11-16T07:59:00.000Z'),
        workflow,
      });
      await h.pass();
      const [firing] = firingOf(h, schedule.scheduleId);
      expect(firing).toMatchObject({
        status: 'refused',
        gate: 'executionContext',
      });
      expect(firing?.message).toMatch(/Orchestrator/);
      expect(h.starts).toHaveLength(0);
    },
  );

  it("refuses a snapshot with a package, which the cloud doesn't hold", async () => {
    const h = harness({ now: new Date('2026-11-16T08:00:05.000Z') });
    const schedule = h.add({
      updatedAt: new Date('2026-11-16T07:59:00.000Z'),
      workflow: {
        kind: 'snapshot',
        contentHash: sha256(CHAT_AUTOMATION),
        packageDigest: `pp:v1:${'A'.repeat(43)}`,
      },
    });
    await h.pass();
    expect(firingOf(h, schedule.scheduleId)[0]).toMatchObject({
      status: 'refused',
      failureCode: 'core.pipeline.sourceUnavailable',
    });
  });
});

describe('gates', () => {
  async function fired(
    overrides: Partial<MemorySchedule>,
    setup: (
      h: ReturnType<typeof harness>,
      schedule: MemorySchedule,
    ) => void = () => undefined,
    options: Parameters<typeof harness>[0] = {},
  ) {
    const h = harness({
      now: new Date('2026-11-16T08:00:05.000Z'),
      ...options,
    });
    const schedule = h.add({
      updatedAt: new Date('2026-11-16T07:59:00.000Z'),
      ...overrides,
    });
    await h.engine.tick();
    setup(h, schedule);
    await h.engine.drain();
    const [firing] = firingOf(h, schedule.scheduleId);
    if (firing === undefined) throw new Error('no firing');
    return { h, schedule, firing, operation: operationOf(h, firing) };
  }

  it('skips a slot whose schedule was deleted or turned off before it started', async () => {
    const removed = await fired({}, (h, schedule) => {
      h.schedules.delete(schedule.scheduleId);
    });
    expect(removed.firing).toMatchObject({ status: 'skipped', gate: 'pause' });
    expect(removed.operation.record?.disposition).toBe('skipped');
    const off = await fired({}, (_h, schedule) => {
      schedule.enabled = false;
    });
    expect(off.firing).toMatchObject({ status: 'skipped', gate: 'pause' });
    expect(off.h.starts).toHaveLength(0);
  });

  it('skips a slot while the previous run is still active, as desktop does', async () => {
    const { h, firing, operation } = await fired({}, (h, schedule) => {
      h.runs.set('cloud-schedule:an-earlier-firing', {
        id: randomUUID(),
        scheduleId: schedule.scheduleId,
        owner: 'principal:user:u-7',
        active: true,
      });
    });
    expect(firing).toMatchObject({ status: 'skipped', gate: 'busyTarget' });
    expect(operation.record?.gates).toContainEqual(
      expect.objectContaining({ gate: 'busyTarget', decision: 'skipped' }),
    );
    expect(h.starts).toHaveLength(0);
  });

  it('skips a slot while the previous run is still active, also after the schedule changed owner', async () => {
    const { firing, h } = await fired(
      { runOwner: `org:${ORG}` },
      (h, schedule) => {
        h.runs.set('cloud-schedule:an-earlier-firing', {
          id: randomUUID(),
          scheduleId: schedule.scheduleId,
          owner: 'principal:user:u-7',
          active: true,
        });
      },
    );
    expect(firing).toMatchObject({ status: 'skipped', gate: 'busyTarget' });
    expect(h.starts).toHaveLength(0);
  });

  it('refuses an If command, which nothing runs in the cloud yet', async () => {
    const { firing, operation } = await fired({
      runCondition: 'test -f ready',
    });
    expect(firing).toMatchObject({ status: 'refused', gate: 'commandGate' });
    expect(operation.failure?.code).toBe('core.initiatedWork.gate.commandGate');
  });

  it("refuses an owner the person no longer belongs to, or a person who can't start runs", async () => {
    const left = await fired({
      runOwner: 'org:55555555-5555-4555-8555-555555555555',
    });
    expect(left.firing).toMatchObject({ status: 'refused', gate: 'owner' });
    expect(left.operation.record?.gates).toContainEqual(
      expect.objectContaining({ gate: 'owner', decision: 'refused' }),
    );
    const gone = await fired({}, (h) => h.sessionsDenied.add(7));
    expect(gone.firing).toMatchObject({ status: 'refused', gate: 'owner' });
  });

  it('runs an organization schedule for the organization', async () => {
    const { h, operation } = await fired({ runOwner: `org:${ORG}` });
    expect(operation.owner).toEqual({ kind: 'organization', id: ORG });
    expect(h.starts[0]?.owner).toBe(`org:${ORG}`);
  });

  it('ends a start the run service refuses with its reason', async () => {
    const { firing, operation } = await fired({}, undefined, {
      startRefuses: true,
    });
    expect(firing).toMatchObject({
      status: 'refused',
      failureCode: 'core.pipeline.cloudRunRefused',
    });
    expect(operation.failure).toMatchObject({
      code: 'core.pipeline.cloudRunRefused',
    });
  });

  it('retries a failing start with backoff, keyed by the firing, and gives up after its last try', async () => {
    const h = harness({
      now: new Date('2026-11-16T08:00:05.000Z'),
      startFails: CLOUD_SCHEDULE_LAUNCH_ATTEMPTS_MAX,
    });
    const schedule = h.add({ updatedAt: new Date('2026-11-16T07:59:00.000Z') });
    await h.pass();
    const [firing] = firingOf(h, schedule.scheduleId);
    expect(firing).toMatchObject({ status: 'waiting', attempts: 1 });
    for (
      let attempt = 2;
      attempt <= CLOUD_SCHEDULE_LAUNCH_ATTEMPTS_MAX;
      attempt += 1
    ) {
      h.advance(31 * 60_000);
      await h.engine.drain();
    }
    expect(h.firings.get(firing?.id ?? '')).toMatchObject({ status: 'failed' });
    expect(operationOf(h, firing ?? { operationId: '' }).failure?.code).toBe(
      'core.initiatedWork.run.failed',
    );
  });

  it('starts one run at a time for a schedule, however many of its slots are pending and drains run', async () => {
    const h = harness({ now: new Date('2026-11-16T05:00:30.000Z') });
    const schedule = h.add({
      updatedAt: new Date('2026-11-16T04:59:00.000Z'),
      trigger: { kind: 'cron', expression: '* * * * *', timeZone: 'UTC' },
    });
    // Three slots recorded while no drain ran.
    for (const at of [
      '2026-11-16T05:00:30.000Z',
      '2026-11-16T05:01:30.000Z',
      '2026-11-16T05:02:30.000Z',
    ]) {
      h.at(at);
      await h.engine.tick();
    }
    expect(firingOf(h, schedule.scheduleId)).toHaveLength(3);
    const a = h.worker('worker-a');
    const b = h.worker('worker-b');
    await Promise.all([a.drain(), b.drain()]);
    await Promise.all([a.drain(), b.drain()]);
    await Promise.all([a.drain(), b.drain()]);
    expect(h.runs.size).toBe(1);
    expect(firingOf(h, schedule.scheduleId).map((f) => f.status)).toEqual([
      'launched',
      'skipped',
      'skipped',
    ]);
  });

  it('keeps a recorded run as the firing’s when the schedule was turned off before the retry', async () => {
    const h = harness({ now: new Date('2026-11-16T08:00:05.000Z') });
    const schedule = h.add({ updatedAt: new Date('2026-11-16T07:59:00.000Z') });
    await h.engine.tick();
    const [claimed] = await h.store.claimFirings({
      now: h.now(),
      leaseUntil: new Date(h.now().getTime() + CLOUD_SCHEDULE_LAUNCH_LEASE_MS),
      limit: 1,
    });
    if (claimed === undefined) throw new Error('no claim');
    // The start was recorded, then the drain died; then the schedule was
    // turned off.
    await h.deps.start(sessionOf(7), {
      definitionId: 'curated:digest',
      owner: 'personal',
      inputs: {},
      origin: { kind: 'automation', sourceId: schedule.scheduleId },
      idempotencyKey: cloudScheduleStartKey(claimed.id),
    });
    schedule.enabled = false;
    h.advance(CLOUD_SCHEDULE_LAUNCH_LEASE_MS);
    await h.engine.drain();
    expect(h.firings.get(claimed.id)).toMatchObject({ status: 'launched' });
    expect(operationOf(h, claimed).record?.disposition).toBe('ran');
  });

  it('admits a run whose admission was lost by sending its kept start again, even once the schedule is off', async () => {
    const h = harness({ now: new Date('2026-11-16T08:00:05.000Z') });
    const schedule = h.add({ updatedAt: new Date('2026-11-16T07:59:00.000Z') });
    h.failures.admission = 1;
    await h.pass();
    const [firing] = firingOf(h, schedule.scheduleId);
    if (firing === undefined) throw new Error('no firing');
    expect(firing).toMatchObject({ status: 'waiting', attempts: 1 });
    const [run] = [...h.runs.values()];
    expect(run?.admitted).toBe(false);
    schedule.enabled = false;
    h.advance(31_000);
    await h.engine.drain();
    expect(run?.admitted).toBe(true);
    expect(h.runs.size).toBe(1);
    expect(h.starts.map((start) => start.idempotencyKey)).toEqual([
      cloudScheduleStartKey(firing.id),
      cloudScheduleStartKey(firing.id),
    ]);
    expect(h.starts[1]).toEqual(h.starts[0]);
    expect(h.firings.get(firing.id)).toMatchObject({
      status: 'launched',
      executionId: run?.id,
    });
  });

  it("cancels a run whose admission couldn't be repaired, so the schedule's next slots still run", async () => {
    const h = harness({ now: new Date('2026-11-16T08:00:05.000Z') });
    const schedule = h.add({
      updatedAt: new Date('2026-11-16T07:59:00.000Z'),
      trigger: { kind: 'cron', expression: '0 * * * *', timeZone: 'UTC' },
    });
    h.failures.admission = 1;
    await h.pass();
    const [firing] = firingOf(h, schedule.scheduleId);
    if (firing === undefined) throw new Error('no firing');
    // Cloud runs stop while it retries: the resend is refused each time.
    h.failures.refuse = true;
    for (
      let attempt = 2;
      attempt <= CLOUD_SCHEDULE_LAUNCH_ATTEMPTS_MAX;
      attempt += 1
    ) {
      h.advance(31 * 60_000);
      await h.engine.drain();
    }
    const [run] = [...h.runs.values()];
    expect(run?.active).toBe(false);
    expect(h.firings.get(firing.id)).toMatchObject({ status: 'failed' });
    // Runs start again: the next slot isn't held by the cancelled one.
    h.failures.refuse = false;
    h.at('2026-11-16T13:00:05.000Z');
    await h.pass();
    expect(firingOf(h, schedule.scheduleId).at(-1)).toMatchObject({
      status: 'launched',
    });
  });

  it("retries a recorded run's resend while the person can't start runs, and cancels it once it gives up", async () => {
    const h = harness({ now: new Date('2026-11-16T08:00:05.000Z') });
    const schedule = h.add({
      updatedAt: new Date('2026-11-16T07:59:00.000Z'),
      trigger: { kind: 'cron', expression: '0 * * * *', timeZone: 'UTC' },
    });
    h.failures.admission = 1;
    await h.pass();
    const [firing] = firingOf(h, schedule.scheduleId);
    if (firing === undefined) throw new Error('no firing');
    h.sessionsDenied.add(7);
    h.advance(31_000);
    await h.engine.drain();
    expect(h.firings.get(firing.id)).toMatchObject({
      status: 'waiting',
      attempts: 2,
    });
    for (
      let attempt = 3;
      attempt <= CLOUD_SCHEDULE_LAUNCH_ATTEMPTS_MAX;
      attempt += 1
    ) {
      h.advance(31 * 60_000);
      await h.engine.drain();
    }
    expect(h.firings.get(firing.id)).toMatchObject({ status: 'failed' });
    expect([...h.runs.values()][0]?.active).toBe(false);
  });

  it('ends a firing failed when its run was abandoned but the firing never settled', async () => {
    const h = harness({ now: new Date('2026-11-16T08:00:05.000Z') });
    const schedule = h.add({ updatedAt: new Date('2026-11-16T07:59:00.000Z') });
    h.failures.admission = 1;
    await h.pass();
    const [firing] = firingOf(h, schedule.scheduleId);
    const [run] = [...h.runs.values()];
    if (firing === undefined || run === undefined) throw new Error('no run');
    // A give-up cancelled the run, then the worker died before settling.
    run.active = false;
    run.abandoned = true;
    h.advance(31_000);
    await h.engine.drain();
    expect(h.firings.get(firing.id)).toMatchObject({ status: 'failed' });
    expect(h.starts).toHaveLength(1);
  });

  it('skips a snapshot slot whose schedule moved to another workflow before it was recorded', async () => {
    const h = harness({ now: new Date('2026-11-16T08:00:05.000Z') });
    const contentHash = sha256(CHAT_AUTOMATION);
    const schedule = h.add({
      updatedAt: new Date('2026-11-16T07:59:00.000Z'),
      workflow: { kind: 'snapshot', contentHash, packageDigest: null },
    });
    await h.engine.tick();
    // The edit's snapshot cleanup ran before the slot was recorded.
    schedule.revision += 1;
    await h.engine.drain();
    const [firing] = firingOf(h, schedule.scheduleId);
    expect(firing).toMatchObject({ status: 'skipped', gate: 'pause' });
    expect(h.starts).toHaveLength(0);
  });

  it('answers the run a lapsed start recorded, starting nothing twice', async () => {
    const h = harness({ now: new Date('2026-11-16T08:00:05.000Z') });
    const schedule = h.add({ updatedAt: new Date('2026-11-16T07:59:00.000Z') });
    await h.engine.tick();
    // A drain claims the firing and dies after its start was recorded.
    const [claimed] = await h.store.claimFirings({
      now: h.now(),
      leaseUntil: new Date(h.now().getTime() + CLOUD_SCHEDULE_LAUNCH_LEASE_MS),
      limit: 1,
    });
    if (claimed === undefined) throw new Error('no claim');
    await h.deps.start(sessionOf(7), {
      definitionId: 'curated:digest',
      owner: 'personal',
      inputs: {},
      origin: { kind: 'automation', sourceId: schedule.scheduleId },
      idempotencyKey: cloudScheduleStartKey(claimed.id),
    });
    h.advance(CLOUD_SCHEDULE_LAUNCH_LEASE_MS);
    await h.engine.drain();
    // Its own run doesn't hold it back; the keyed start answers it.
    expect(h.firings.get(claimed.id)).toMatchObject({ status: 'launched' });
    expect(h.runs.size).toBe(1);
  });
});

describe('the worker loop', () => {
  it('ticks until shutdown, and a failed tick never stops it', async () => {
    const controller = new AbortController();
    const logged: string[] = [];
    let ticks = 0;
    await runCloudScheduleLoop({
      signal: controller.signal,
      intervalMs: 20_000,
      logger: {
        info: (event: string) => logged.push(event),
        warn: () => undefined,
        error: (event: string) => logged.push(event),
        debug: () => undefined,
      } as never,
      async drain() {
        ticks += 1;
        if (ticks === 1) throw new Error('database unavailable');
        return { fired: 1, launched: 1, swept: 0 };
      },
      async sleep() {
        if (ticks >= 2) controller.abort();
      },
    });
    expect(ticks).toBe(2);
    expect(logged).toEqual([
      'cloud_schedules.loop_error',
      'cloud_schedules.drained',
    ]);
  });
});
