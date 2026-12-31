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

const workflowFor = (scope: string) => `name: Test
scope: ${scope}
on: dispatch
jobs:
  run_job:
    steps:
      - run: echo done
`;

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

function sessionOf(userId: number): WebCoreSession {
  const base = webCoreTestSession(userId);
  return { ...base, user: { ...base.user, organizationExternalIds: [ORG] } };
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type MemorySchedule = Omit<Mutable<CloudScheduleClaim>, 'leaseOwner'> & {
  enabled: boolean;
  leaseOwner: string | null;
  leaseExpiresAt: Date | null;
};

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

type MemoryFiring = Mutable<CloudScheduleFiring> & {
  launch: CloudScheduleLaunch;
};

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
    ...row,
    inputs: { ...row.inputs },
    leaseOwner: row.leaseOwner ?? '',
  });
  const heldFiring = ({
    id,
    claimToken,
  }: Pick<CloudScheduleFiring, 'id' | 'claimToken'>) => {
    const row = firings.get(id);
    return claimToken !== null &&
      row?.status === 'launching' &&
      row.claimToken === claimToken
      ? row
      : null;
  };
  const forOperation = (id: string) =>
    [...firings.values()].find((f) => f.operationId === id);
  const dueAt = (at: Date | null, now: Date) => at === null || at <= now;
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
    if (forOperation(operation.operationId)) return;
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
  const cleanup = (f: MemoryFiring) =>
    f.status === 'skipped' &&
    f.failureCode === CLOUD_SCHEDULE_UNAPPROVED_WORKFLOW &&
    f.worktreeId !== null;
  const store: CloudScheduleStore = {
    async claimDue({ now, leaseOwner, leaseUntil, limit }) {
      const due = [...schedules.values()]
        .filter(
          (row) =>
            row.enabled &&
            dueAt(row.leaseExpiresAt, now) &&
            (row.armedRevision !== row.revision ||
              (row.nextFireAt !== null && row.nextFireAt <= now)),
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
      insertFiring(operation);
      return {
        operationId: operation.operationId,
        created: existing === undefined,
      };
    },
    async advance(claim, fired, next) {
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
      const all = [...firings.values()];
      const held = new Set(
        all
          .filter(
            (f) => f.status === 'launching' && !dueAt(f.leaseExpiresAt, now),
          )
          .map((f) => f.scheduleId),
      );
      const due: CloudScheduleFiring[] = [];
      for (const row of all) {
        if (due.length >= limit) break;
        if (held.has(row.scheduleId)) continue;
        const ready =
          row.status === 'waiting'
            ? dueAt(row.nextAttemptAt, now)
            : row.status === 'launching' &&
              row.leaseExpiresAt !== null &&
              row.leaseExpiresAt <= now;
        if (!ready) continue;
        held.add(row.scheduleId);
        Object.assign(row, {
          status: 'launching',
          leaseExpiresAt: leaseUntil,
          claimToken,
        });
        due.push(toFiring(row));
      }
      return due;
    },
    async prepareStart(claimed, request) {
      const firing = heldFiring(claimed);
      if (!firing) return false;
      firing.startRequest = structuredClone(request);
      return true;
    },
    async settle(claimed, change) {
      const firing = heldFiring(claimed);
      if (!firing) return false;
      Object.assign(firing, change, { leaseExpiresAt: null, claimToken: null });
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
      const firing = forOperation(operationId);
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
        .filter((op) => {
          const firing = forOperation(op.operationId);
          return (
            op.status === 'queued' &&
            firing &&
            ['launched', 'skipped', 'refused', 'failed'].includes(firing.status)
          );
        })
        .slice(0, limit)
        .map((op) => op.operationId);
    },
    async restoreOrphans(cutoff, limit) {
      const missing = [...operations.values()]
        .filter(
          (op) =>
            op.status === 'queued' &&
            op.createdAt <= cutoff &&
            !forOperation(op.operationId),
        )
        .slice(0, limit);
      missing.forEach(insertFiring);
      return missing.length;
    },
    async sweepExpired() {
      return 0;
    },
    async settleUnapproved(claimed, change) {
      const firing = heldFiring(claimed);
      if (!firing) return 'lost';
      if (runs.has(cloudScheduleStartKey(claimed.id))) return 'run';
      Object.assign(firing, change, {
        leaseExpiresAt: null,
        claimToken: null,
        status: 'skipped',
        gate: 'executionContext',
        attempts: 0,
        nextAttemptAt: null,
      });
      return 'settled';
    },
    async worktreeCreateInFlight() {
      return false;
    },
    async pendingWorktreeCleanups(now, limit) {
      return [...firings.values()]
        .filter((f) => cleanup(f) && dueAt(f.nextAttemptAt, now))
        .slice(0, limit)
        .map(toFiring);
    },
    async deferWorktreeCleanup(id, worktreeId, retry) {
      const f = firings.get(id);
      if (f && cleanup(f) && f.worktreeId === worktreeId)
        Object.assign(f, retry);
    },
    async finishWorktreeCleanup(id, worktreeId) {
      const f = firings.get(id);
      if (f && cleanup(f) && f.worktreeId === worktreeId) f.worktreeId = null;
    },
  };
  return { store, schedules, operations, firings, runs, faults };
}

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
  } = {},
) {
  let now = options.now ?? new Date('2026-11-16T08:00:00.000Z');
  const clock = (): Date => now;
  const memory = memoryStore(clock);
  const documents = new Map<string, string>([
    ['curated:digest', workflowFor('global')],
    ['curated:review', workflowFor('worktree')],
    ['curated:tidy', workflowFor('directory')],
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
    leaseOwner: 'worker-a',
    now: clock,
  };
  const engine = createCloudSchedules(deps);
  return {
    ...memory,
    deps,
    engine,
    snapshots,
    worktrees,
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
  const ny = 'America/New_York';
  it.each<[string, string, string, string[], string[]?]>([
    [
      '45 23 * * *',
      '2026-06-01T00:00Z',
      'Asia/Kolkata',
      ['2026-06-01T23:45'],
      ['2026-06-01T18:15'],
    ],
    [
      '30 2 * * *',
      '2026-03-06T12:00Z',
      ny,
      ['2026-03-07T02:30', '2026-03-09T02:30', '2026-03-10T02:30'],
    ],
    [
      '0 * * * *',
      '2026-03-29T00:30Z',
      'Europe/Paris',
      ['2026-03-29T03:00', '2026-03-29T04:00'],
      ['2026-03-29T01:00', '2026-03-29T02:00'],
    ],
    [
      '*/30 1 * * *',
      '2026-11-01T04:00Z',
      ny,
      ['2026-11-01T01:00', '2026-11-01T01:30', '2026-11-02T01:00'],
      ['2026-11-01T05:00', '2026-11-01T05:30', '2026-11-02T06:00'],
    ],
    ['30 1 * * *', '2026-11-01T06:10Z', ny, ['2026-11-02T01:30']],
    [
      '0 9 1 * 1',
      '2026-06-01T00:00Z',
      'UTC',
      ['2026-06-01T09:00', '2026-06-08T09:00', '2026-06-15T09:00'],
    ],
    ['0 9 * * 7', '2026-11-16T00:00Z', 'UTC', ['2026-11-22T09:00']],
    ['0 0 29 2 *', '2026-01-01T00:00Z', 'UTC', ['2028-02-29T00:00']],
    ['not a cron', '2026-01-01T00:00Z', 'UTC', []],
  ])(
    'resolves %s slots from %s in %s',
    (expression, from, zone, local, instants = []) => {
      let after = new Date(from);
      if (!local.length)
        expect(nextCronSlot(expression, zone, after)).toBeNull();
      for (const [i, time] of local.entries()) {
        const slot = nextCronSlot(expression, zone, after);
        if (!slot) throw new Error('Missing slot ' + time);
        expect(slot.key).toBe('cron:' + zone + ':' + time);
        const utc = zone === 'UTC' ? time : instants[i];
        if (utc) expect(slot.at).toEqual(new Date(utc + 'Z'));
        after = slot.at;
      }
    },
  );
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

async function fired(
  overrides: Partial<MemorySchedule>,
  setup: (
    h: ReturnType<typeof harness>,
    schedule: MemorySchedule,
  ) => void = () => undefined,
  options: Parameters<typeof harness>[0] = {},
) {
  const h = harness({ now: new Date('2026-11-16T08:00:05.000Z'), ...options });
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
describe('firing', () => {
  const morning = () => {
    const h = harness({ now: new Date('2026-11-16T07:59:00Z') });
    const schedule = h.add({ updatedAt: new Date('2026-11-15T12:00Z') });
    return { h, schedule };
  };
  const due = '2026-11-16T08:00:05.000Z';
  const slot = 'cron:Europe/Paris:2026-11-16T09:00';
  it('records each slot as initiated work and starts its run as the schedule’s person, with every desktop closed', async () => {
    const { h, schedule } = morning();
    const { scheduleId } = schedule;
    const a = h.worker('worker-a'),
      b = h.worker('worker-b');
    expect(await h.pass(a, b)).toBe(0);
    expect(schedule.nextFireSlot).toBe(slot);
    expect(h.operations.size).toBe(0);
    h.at(due);
    expect(await h.pass(a, b, a)).toBe(1);
    const fired = firingOf(h, scheduleId);
    expect(fired).toHaveLength(1);
    const [firing] = fired;
    if (!firing) throw new Error('Missing firing');
    const origin = {
      kind: 'automation',
      sourceId: scheduleId,
      occurrenceKey: slot,
    };
    expect(operationOf(h, firing)).toMatchObject({
      receiptKey: cloudScheduleReceiptKey(scheduleId, slot),
      owner: { kind: 'principal', id: 'user:u-7' },
      origin: {
        ...origin,
        context: {
          trigger: 'scheduled',
          timeZone: 'Europe/Paris',
          executionLocation: 'cloud',
        },
      },
      status: 'completed',
      record: {
        disposition: 'ran',
        gates: [
          { gate: 'dedup', decision: 'passed' },
          { gate: 'pause', decision: 'passed' },
          { gate: 'owner', decision: 'passed' },
        ],
        artifacts: [{ kind: 'pipelineExecution', actionIndex: 0 }],
      },
    });
    expect(h.starts).toEqual([
      {
        definitionId: 'curated:digest',
        owner: 'personal',
        inputs: { topic: 'news' },
        origin,
        scheduleId,
        idempotencyKey: `cloud-schedule:${firing.id}`,
      },
    ]);
    expect(schedule.nextFireSlot).toBe('cron:Europe/Paris:2026-11-17T09:00');
    expect(schedule.lastFiredSlot).toBe(slot);
  });

  it.each<'advance' | 'firingInsert'>(['advance', 'firingInsert'])(
    'recovers one scheduled start after a failed %s',
    async (fault) => {
      const { h, schedule } = morning();
      await h.pass();
      h.at(due);
      h.faults[fault] = 1;
      const worker = h.worker('worker-b');
      if (fault === 'advance') {
        await h.engine.tick();
        expect(schedule.lastFiredSlot).toBeNull();
        schedule.leaseOwner = 'worker-a';
        schedule.leaseExpiresAt = new Date(
          h.now().getTime() + CLOUD_SCHEDULE_LEASE_MS,
        );
        expect(await h.pass(worker)).toBe(0);
      } else {
        await h.pass();
        expect(h.operations.size).toBe(1);
        expect(h.firings.size).toBe(0);
      }
      h.advance(CLOUD_SCHEDULE_LEASE_MS);
      const count = await h.pass(worker);
      if (fault === 'advance') {
        expect(count).toBe(0);
        expect(schedule.lastFiredSlot).toBe(slot);
      }
      expect(h.operations.size).toBe(1);
      expect(firingOf(h, schedule.scheduleId)).toHaveLength(1);
      expect(h.starts).toHaveLength(1);
      if (fault === 'advance') return;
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
    },
  );

  it('fires a slot due just before it was armed, but never an old one', async () => {
    const h = harness({ now: new Date('2026-11-16T08:00:20.000Z') });
    const fresh = h.add({ updatedAt: new Date('2026-11-16T07:59:50.000Z') });
    const old = h.add({
      updatedAt: new Date('2026-11-01T12:00:00.000Z'),
      trigger: { kind: 'cron', expression: '30 * * * *', timeZone: 'UTC' },
    });
    await h.pass();
    expect(firingOf(h, fresh.scheduleId)).toHaveLength(1);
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
  const hourly = {
    kind: 'cron' as const,
    expression: '0 * * * *',
    timeZone: 'UTC',
  };

  it.each([false, true])(
    'skips the slot already fired on desktop after moving to cloud (edited %s)',
    async (edited) => {
      const h = harness({ now: new Date('2026-11-16T08:59:58.000Z') });
      const moved = h.add({
        trigger: hourly,
        updatedAt: new Date('2026-11-16T08:59:57.000Z'),
        firedThrough: new Date('2026-11-16T09:00:00.000Z'),
      });
      await h.pass();
      if (edited) {
        moved.revision++;
        moved.updatedAt = new Date('2026-11-16T08:59:59Z');
      }
      h.at(edited ? '2026-11-16T09:00:30Z' : '2026-11-16T09:00:10Z');
      await h.pass();
      expect(firingOf(h, moved.scheduleId)).toHaveLength(0);
      expect(moved.nextFireSlot).toBe('cron:UTC:2026-11-16T10:00');
      h.at('2026-11-16T10:00:05.000Z');
      await h.pass(h.engine, h.worker('worker-b'));
      expect(firingOf(h, moved.scheduleId).map((f) => f.slotKey)).toEqual([
        'cron:UTC:2026-11-16T10:00',
      ]);
      expect(moved.firedThrough?.toISOString()).toBe(
        '2026-11-16T10:00:00.000Z',
      );
    },
  );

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
    h.faults.firingInsert = 1;
    await h.pass();
    expect(h.firings.size).toBe(0);
    expect(schedule.firedThrough?.toISOString()).toBe(
      '2026-11-16T09:00:00.000Z',
    );
    h.advance(CLOUD_SCHEDULE_LEASE_MS);
    await h.pass(h.worker('worker-b'));
    expect(firingOf(h, schedule.scheduleId)).toHaveLength(1);
    expect(schedule.firedThrough?.toISOString()).toBe(
      '2026-11-16T09:00:00.000Z',
    );
  });
});

describe('destinations', () => {
  function curated(definitionId: string): Partial<MemorySchedule> {
    return {
      workflow: { kind: 'definition', source: 'curated', definitionId },
    };
  }

  async function fireWith(
    destination: PipelineScheduleDestination,
    overrides: Partial<MemorySchedule> = {},
  ) {
    return fired({ destination, ...overrides });
  }

  it("runs a project schedule in its cloud project's folder", async () => {
    const { h } = await fireWith(
      { kind: 'project', workspaceId: PROJECT },
      curated('curated:tidy'),
    );
    expect(h.starts[0]?.place).toEqual({ projectId: PROJECT });
  });

  it('runs a task schedule in its cloud worktree, or a Cowork task in its project', async () => {
    const worktree = await fireWith(
      { kind: 'task', workspaceId: PROJECT, taskId: WORKTREE },
      curated('curated:review'),
    );
    expect(worktree.h.starts[0]?.place).toEqual({
      projectId: PROJECT,
      worktreeId: WORKTREE,
    });
    const cowork = await fireWith(
      { kind: 'task', workspaceId: COWORK, taskId: 'task-in-cowork' },
      curated('curated:tidy'),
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
      curated('curated:review'),
    );
    const made = h.created.get(cloudScheduleWorktreeKey(firing.id));
    expect(made).toMatchObject({ base: BASE_WORKTREE });
    expect(h.starts).toHaveLength(0);
    expect(h.firings.get(firing.id)).toMatchObject({
      status: 'waiting',
      worktreeId: made?.worktreeId,
    });
    h.advance(20_000);
    await h.pass();
    expect(h.created.size).toBe(1);
    expect(h.starts).toHaveLength(0);
    const worktree = h.worktrees.get(made?.worktreeId ?? '');
    if (worktree === undefined) throw new Error('no worktree');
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

  it.each(['fails', 'times out'])(
    'refuses a new worktree when setup %s',
    async (reason) => {
      const { h, firing, operation } = await fireWith(
        { kind: 'new_worktree', workspaceId: PROJECT },
        curated('curated:review'),
      );
      if (reason === 'fails') {
        const made = h.created.get(cloudScheduleWorktreeKey(firing.id));
        const worktree = h.worktrees.get(made?.worktreeId ?? '');
        if (worktree === undefined) throw new Error('no worktree');
        worktree.state = 'ready';
        worktree.setup = 'failed';
        h.advance(20000);
      } else h.advance(CLOUD_SCHEDULE_WORKTREE_WAIT_MS + 60000);
      await h.pass();
      expect(h.firings.get(firing.id)?.status).toBe('refused');
      expect(operation.failure?.code).toBe('core.pipeline.targetUnavailable');
      expect(h.starts).toHaveLength(0);
    },
  );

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
      curated('curated:review'),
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
      curated('curated:review'),
    ],
  ])('refuses %s', async (_name, destination, overrides) => {
    const { h, operation } = await fireWith(destination, overrides);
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
    const contentHash = sha256(CHAT_AUTOMATION);
    const { h, schedule } = await fired(
      {
        sourcePipelineId: 'owned-chat-automation-1',
        workflow: { kind: 'snapshot', contentHash, packageDigest: null },
        inputs: { project_id: COWORK, prompt: 'Summarize yesterday' },
      },
      (h) => h.snapshots.set(contentHash, CHAT_AUTOMATION),
    );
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

  it.each(['a shared or curated definition', 'a snapshot'])(
    'refuses a converted Orchestrator workflow as %s',
    async (source) => {
      const contentHash = sha256(ORCHESTRATOR_AUTOMATION);
      const workflow: PipelineScheduleWorkflow =
        source === 'a snapshot'
          ? { kind: 'snapshot', contentHash, packageDigest: null }
          : {
              kind: 'definition',
              source: 'curated',
              definitionId: 'curated:advisor',
            };
      const { h, firing } = await fired({ workflow }, (h) =>
        h.snapshots.set(contentHash, ORCHESTRATOR_AUTOMATION),
      );
      expect(firing).toMatchObject({
        status: 'refused',
        gate: 'executionContext',
      });
      expect(h.starts).toHaveLength(0);
    },
  );

  it("refuses a snapshot with a package, which the cloud doesn't hold", async () => {
    const { firing } = await fired({
      workflow: {
        kind: 'snapshot',
        contentHash: sha256(CHAT_AUTOMATION),
        packageDigest: `pp:v1:${'A'.repeat(43)}`,
      },
    });
    expect(firing).toMatchObject({
      status: 'refused',
      failureCode: 'core.pipeline.sourceUnavailable',
    });
  });
});

describe('gates', () => {
  it('skips a slot whose schedule was deleted or turned off before it started', async () => {
    const removed = await fired({}, (h, schedule) => {
      h.schedules.delete(schedule.scheduleId);
    });
    expect(removed.firing).toMatchObject({ status: 'skipped', gate: 'pause' });
    expect(removed.operation.record?.disposition).toBe('skipped');
    expect(removed.h.starts).toHaveLength(0);
    const off = await fired({}, (_h, schedule) => {
      schedule.enabled = false;
    });
    expect(off.firing).toMatchObject({ status: 'skipped', gate: 'pause' });
    expect(off.h.starts).toHaveLength(0);
  });

  it.each([false, true])(
    'skips an active schedule even if ownership changed (organization %s)',
    async (changed) => {
      const { h, firing, operation } = await fired(
        changed ? { runOwner: 'org:' + ORG } : {},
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
      expect(operation.record?.gates).toContainEqual(
        expect.objectContaining({ gate: 'busyTarget', decision: 'skipped' }),
      );
      expect(h.starts).toHaveLength(0);
    },
  );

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

  async function exhaust(h: ReturnType<typeof harness>, first = 2) {
    for (
      let attempt = first;
      attempt <= CLOUD_SCHEDULE_LAUNCH_ATTEMPTS_MAX;
      attempt++
    ) {
      h.advance(31 * 60000);
      await h.engine.drain();
    }
  }
  it('retries a failing start with backoff, keyed by the firing, and gives up after its last try', async () => {
    const { h, firing, operation } = await fired({}, undefined, {
      startFails: CLOUD_SCHEDULE_LAUNCH_ATTEMPTS_MAX,
    });
    expect(firing).toMatchObject({
      status: 'waiting',
      attempts: 1,
      nextAttemptAt: new Date(h.now().getTime() + 30_000),
    });
    h.advance(30_000);
    await h.engine.drain();
    expect(firing).toMatchObject({
      status: 'waiting',
      attempts: 2,
      nextAttemptAt: new Date(h.now().getTime() + 60_000),
    });
    await exhaust(h, 3);
    expect(firing.status).toBe('failed');
    expect(operation.failure?.code).toBe('core.initiatedWork.run.failed');
  });

  it('starts one run at a time for a schedule, however many of its slots are pending and drains run', async () => {
    const h = harness({ now: new Date('2026-11-16T05:00:30.000Z') });
    const schedule = h.add({
      updatedAt: new Date('2026-11-16T04:59:00.000Z'),
      trigger: { kind: 'cron', expression: '* * * * *', timeZone: 'UTC' },
    });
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
    for (let i = 0; i < 3; i++) await Promise.all([a.drain(), b.drain()]);
    expect(h.runs.size).toBe(1);
    expect(h.starts).toHaveLength(1);
    expect(firingOf(h, schedule.scheduleId).map((f) => f.status)).toEqual([
      'launched',
      'skipped',
      'skipped',
    ]);
  });

  async function recordedStart() {
    const h = harness({ now: new Date('2026-11-16T08:00:05.000Z') });
    const schedule = h.add({ updatedAt: new Date('2026-11-16T07:59:00.000Z') });
    await h.engine.tick();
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
    return { h, schedule, claimed };
  }

  it.each([true, false])(
    'settles an already recorded run after the claim lapses (disabled %s)',
    async (disabled) => {
      const { h, schedule, claimed } = await recordedStart();
      schedule.enabled = !disabled;
      h.advance(CLOUD_SCHEDULE_LAUNCH_LEASE_MS);
      await h.engine.drain();
      expect(h.firings.get(claimed.id)).toMatchObject({ status: 'launched' });
      expect(operationOf(h, claimed).record?.disposition).toBe('ran');
      expect(h.starts).toHaveLength(1);
      expect(h.runs.size).toBe(1);
    },
  );

  it('admits a run whose admission was lost by sending its kept start again, even once the schedule is off', async () => {
    const { h, schedule, firing } = await failedAdmission();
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

  async function failedAdmission() {
    const h = harness({ now: new Date('2026-11-16T08:00:05.000Z') });
    const schedule = h.add({
      updatedAt: new Date('2026-11-16T07:59:00.000Z'),
      trigger: { kind: 'cron', expression: '0 * * * *', timeZone: 'UTC' },
    });
    h.failures.admission = 1;
    await h.pass();
    const [firing] = firingOf(h, schedule.scheduleId);
    if (firing === undefined) throw new Error('no firing');
    return { h, schedule, firing };
  }

  it.each(['service refusal', 'lost session'])(
    'cancels the run after admission retries exhaust on %s',
    async (reason) => {
      const { h, schedule, firing } = await failedAdmission();
      if (reason === 'lost session') {
        h.sessionsDenied.add(7);
        h.advance(31000);
        await h.engine.drain();
        expect(firing).toMatchObject({ status: 'waiting', attempts: 2 });
        await exhaust(h, 3);
      } else {
        h.failures.refuse = true;
        await exhaust(h);
      }
      expect(firing.status).toBe('failed');
      expect([...h.runs.values()][0]?.active).toBe(false);
      if (reason === 'service refusal') {
        h.failures.refuse = false;
        h.at('2026-11-16T13:00:05.000Z');
        await h.pass();
        expect(firingOf(h, schedule.scheduleId).at(-1)).toMatchObject({
          status: 'launched',
        });
      }
    },
  );

  it('ends a firing failed when its run was abandoned but the firing never settled', async () => {
    const { h, firing } = await failedAdmission();
    const [run] = [...h.runs.values()];
    if (firing === undefined || run === undefined) throw new Error('no run');
    run.active = false;
    run.abandoned = true;
    h.advance(31_000);
    await h.engine.drain();
    expect(h.firings.get(firing.id)).toMatchObject({ status: 'failed' });
    expect(h.starts).toHaveLength(1);
  });

  it('skips a snapshot slot whose schedule moved to another workflow before it was recorded', async () => {
    const { h, firing } = await fired(
      {
        workflow: {
          kind: 'snapshot',
          contentHash: sha256(CHAT_AUTOMATION),
          packageDigest: null,
        },
      },
      (_h, schedule) => {
        schedule.revision++;
      },
    );
    expect(firing).toMatchObject({ status: 'skipped', gate: 'pause' });
    expect(h.starts).toHaveLength(0);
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
