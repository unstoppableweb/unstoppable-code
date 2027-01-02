jest.mock('@/lib/prisma', () => ({ prisma: {} }));

import { standIn } from '@/test/stand-in';
import { createHash, randomUUID } from 'node:crypto';
import type { PipelineScheduleTrigger } from '@canopy/protocol/canopy-core';
import { runCloudScheduleLoop } from '../../../worker/cloud-run-supervisor-worker';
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
  cloudScheduleStartKey,
  cloudScheduleWorkflowFactsOf,
  createCloudSchedules,
  type CloudScheduleClaim,
  type CloudScheduleDeps,
  type CloudScheduleFiring,
  type CloudScheduleStore,
} from '../cloud-schedules';
import type { WebCoreSession } from '../connections';
import { refuse } from '../operations';
import { nextCronSlot, nextScheduleSlot } from '../pipeline-schedule-clock';
import { webCoreTestSession } from './outcome';

const ORG = '44444444-4444-4444-8444-444444444444';
const PROJECT = '33333333-3333-4333-8333-333333333333';
const COWORK = '66666666-6666-4666-8666-666666666666';
const WORKTREE = '11111111-1111-4111-8111-111111111111';
const BASE_WORKTREE = '22222222-2222-4222-8222-222222222222';
const MISSING = '99999999-9999-4999-8999-999999999999';

const workflowIn = (scope: string): string => `name: Digest
scope: ${scope}
on: dispatch
jobs:
  digest:
    steps:
      - run: echo digest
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

const sha256 = (text: string): string =>
  createHash('sha256').update(text).digest('hex');
const documents = new Map([
  ['curated:digest', workflowIn('global')],
  ['curated:review', workflowIn('worktree')],
  ['curated:tidy', workflowIn('directory')],
  ['curated:advisor', ORCHESTRATOR_AUTOMATION],
  [sha256(CHAT_AUTOMATION), CHAT_AUTOMATION],
  [sha256(ORCHESTRATOR_AUTOMATION), ORCHESTRATOR_AUTOMATION],
]);

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type Schedule = Omit<Mutable<CloudScheduleClaim>, 'leaseOwner'> & {
  enabled: boolean;
  leaseOwner: string | null;
  leaseExpiresAt: Date | null;
};
type Firing = Mutable<CloudScheduleFiring>;
type Recorded = Parameters<CloudScheduleStore['recordFiring']>[0];
type Settled = Partial<Parameters<CloudScheduleStore['completeRun']>[0]>;
type Operation = Recorded &
  Settled & {
    operationId: string;
    status: 'queued' | 'completed' | 'failed';
  };
interface Run {
  id: string;
  scheduleId?: string;
  active: boolean;
  admitted: boolean;
  abandoned: boolean;
}

const minutes = (count: number): number => count * 60_000;
const isPast = (at: Date | null, now: Date): boolean =>
  at === null || at.getTime() <= now.getTime();

function harness(start = '2026-11-16T08:00:05.000Z') {
  let now = new Date(start);
  const schedules = new Map<string, Schedule>();
  const operations = new Map<string, Operation>();
  const firings: Firing[] = [];
  const runs = new Map<string, Run>();
  const starts: CloudRunStartRequest[] = [];
  const created: (string | undefined)[] = [];
  const worktrees = new Map<
    string,
    { state: 'pending' | 'ready'; setup: 'pending' | 'succeeded' | 'failed' }
  >([[WORKTREE, { state: 'ready', setup: 'succeeded' }]]);
  const faults = {
    advance: 0,
    firingInsert: 0,
    start: 0,
    admission: 0,
    refuse: false,
    signedOut: false,
    disabled: false,
  };
  const fail = (fault: 'advance' | 'firingInsert' | 'start' | 'admission') => {
    if (faults[fault] === 0) return;
    faults[fault] -= 1;
    throw new Error(`${fault} failed`);
  };
  const held = (claim: CloudScheduleClaim): Schedule | null => {
    const row = schedules.get(claim.scheduleId);
    return row?.revision === claim.revision &&
      row.leaseOwner === claim.leaseOwner
      ? row
      : null;
  };
  const claimed = ({
    id,
    claimToken,
  }: Pick<CloudScheduleFiring, 'id' | 'claimToken'>): Firing | undefined =>
    firings.find(
      (firing) =>
        firing.id === id &&
        firing.status === 'launching' &&
        firing.claimToken === claimToken,
    );
  const firingFor = (operationId: string): Firing | undefined =>
    firings.find((firing) => firing.operationId === operationId);
  const insertFiring = ({ operationId, launch, userId }: Operation): void => {
    if (firingFor(operationId) !== undefined) return;
    firings.push({
      id: randomUUID(),
      operationId,
      scheduleId: launch.scheduleId,
      userId,
      slotKey: launch.slot.key,
      status: 'waiting',
      launch,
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
      createdAt: now,
    });
  };
  const store: CloudScheduleStore = {
    async claimDue({ leaseOwner, leaseUntil }) {
      const due = [...schedules.values()].filter(
        (row) =>
          row.enabled &&
          isPast(row.leaseExpiresAt, now) &&
          (row.armedRevision !== row.revision ||
            (row.nextFireAt !== null && isPast(row.nextFireAt, now))),
      );
      for (const row of due)
        Object.assign(row, { leaseOwner, leaseExpiresAt: leaseUntil });
      return due.map((row) => ({ ...row, leaseOwner }));
    },
    async arm(claim, slot) {
      const row = held(claim);
      if (row === null) return false;
      row.armedRevision = claim.revision;
      row.nextFireAt = slot?.at ?? null;
      row.nextFireSlot = slot?.key ?? null;
      return true;
    },
    async recordFiring(input) {
      const row = schedules.get(input.launch.scheduleId);
      const at = new Date(input.launch.slot.at);
      if (row !== undefined && isPast(row.firedThrough, at))
        row.firedThrough = at;
      const existing = operations.get(input.receiptKey);
      const operation: Operation = existing ?? {
        ...input,
        operationId: randomUUID(),
        status: 'queued',
      };
      operations.set(input.receiptKey, operation);
      fail('firingInsert');
      insertFiring(operation);
      return {
        operationId: operation.operationId,
        created: existing === undefined,
      };
    },
    async advance(claim, fired, next) {
      fail('advance');
      const row = held(claim);
      if (row === null) return false;
      Object.assign(row, {
        lastFiredSlot: fired.key,
        nextFireAt: next?.at ?? null,
        nextFireSlot: next?.key ?? null,
        leaseOwner: null,
        leaseExpiresAt: null,
      });
      return true;
    },
    async release(claim) {
      const row = held(claim);
      if (row !== null)
        Object.assign(row, { leaseOwner: null, leaseExpiresAt: null });
    },
    current: async (scheduleId) => schedules.get(scheduleId) ?? null,
    async claimFirings({ leaseUntil }) {
      const claimToken = randomUUID();
      const taken = new Set(
        firings
          .filter(
            (f) => f.status === 'launching' && !isPast(f.leaseExpiresAt, now),
          )
          .map((f) => f.scheduleId),
      );
      const due = firings.filter((firing) => {
        const open =
          !taken.has(firing.scheduleId) &&
          ((firing.status === 'waiting' && isPast(firing.nextAttemptAt, now)) ||
            firing.status === 'launching');
        if (open) taken.add(firing.scheduleId);
        return open;
      });
      for (const firing of due)
        Object.assign(firing, {
          status: 'launching',
          leaseExpiresAt: leaseUntil,
          claimToken,
        });
      return due.map((firing) => ({ ...firing }));
    },
    async prepareStart(claim, request) {
      const firing = claimed(claim);
      if (firing === undefined) return false;
      firing.startRequest = structuredClone(request);
      return true;
    },
    async settle(claim, change) {
      const firing = claimed(claim);
      if (firing === undefined) return false;
      Object.assign(firing, change, { leaseExpiresAt: null, claimToken: null });
      return true;
    },
    activeRunKeys: async (scheduleId) =>
      [...runs].flatMap(([key, run]) =>
        run.active && run.scheduleId === scheduleId ? [key] : [],
      ),
    async recordedRunOf(firingId) {
      const run = runs.get(cloudScheduleStartKey(firingId));
      return run === undefined
        ? null
        : { executionId: run.id, abandoned: run.abandoned };
    },
    firingOf: async (operationId) => firingFor(operationId) ?? null,
    async completeRun(input): Promise<void> {
      for (const operation of operations.values())
        if (
          operation.operationId === input.operationId &&
          operation.status === 'queued'
        ) {
          operation.status = input.failure === null ? 'completed' : 'failed';
          Object.assign(operation, input);
        }
    },
    unsettledRuns: async () => [],
    async restoreOrphans(cutoff) {
      const lost = [...operations.values()].filter(
        (operation) =>
          isPast(operation.now, cutoff) &&
          firingFor(operation.operationId) === undefined,
      );
      lost.forEach(insertFiring);
      return lost.length;
    },
    sweepExpired: async () => 0,
    settleUnapproved: async () => 'lost',
    worktreeCreateInFlight: async () => false,
    pendingWorktreeCleanups: async () => [],
    deferWorktreeCleanup: async () => undefined,
    finishWorktreeCleanup: async () => undefined,
  };
  const session = (userId: number): WebCoreSession => {
    const base = webCoreTestSession(userId);
    return { ...base, user: { ...base.user, organizationExternalIds: [ORG] } };
  };
  const deps: CloudScheduleDeps = {
    store,
    enabled: async () => !faults.disabled,
    session: async (userId) => (faults.signedOut ? null : session(userId)),
    operationOwner: async (userId, runOwner) =>
      runOwner === 'personal'
        ? { kind: 'principal', id: `user:u-${userId}` }
        : { kind: 'organization', id: runOwner.slice('org:'.length) },
    destinations: {
      project: async (_session, runOwner, projectId) =>
        runOwner !== 'personal' || ![PROJECT, COWORK].includes(projectId)
          ? null
          : { kind: projectId === COWORK ? 'cowork' : 'repository' },
      worktree: async (_session, projectId, worktreeId) =>
        projectId === PROJECT ? (worktrees.get(worktreeId) ?? null) : null,
      task: async (_session, projectId, taskId) =>
        projectId === COWORK && taskId === 'task-in-cowork',
      async createWorktree(_session, { baseWorktreeId }) {
        const worktreeId = randomUUID();
        created.push(baseWorktreeId);
        worktrees.set(worktreeId, { state: 'pending', setup: 'pending' });
        return worktreeId;
      },
      worktreeIdFor: async () => MISSING,
      removeWorktree: async () => 'removed',
    },
    async workflowFacts(_session, { definitionId }) {
      const snapshot = parseWorkflowSnapshotDefinitionId(definitionId);
      const document = documents.get(snapshot?.contentHash ?? definitionId);
      if (document === undefined)
        throw refuse('not_found', 'This workflow was not found.', {
          code: 'core.pipeline.definitionNotFound',
        });
      return cloudScheduleWorkflowFactsOf(document);
    },
    async start(_session, request) {
      fail('start');
      if (faults.refuse)
        throw refuse('failed_precondition', "Some steps can't run.", {
          code: 'core.pipeline.cloudRunRefused',
        });
      starts.push(request);
      const run = runs.get(request.idempotencyKey) ?? {
        id: randomUUID(),
        scheduleId: request.scheduleId,
        active: true,
        admitted: false,
        abandoned: false,
      };
      runs.set(request.idempotencyKey, run);
      fail('admission');
      run.admitted = true;
      return run.id;
    },
    async abandonRun(executionId) {
      const run = [...runs.values()].find(({ id }) => id === executionId);
      if (run === undefined || run.admitted) return 'kept';
      Object.assign(run, { active: false, abandoned: true });
      return 'cancelled';
    },
    leaseOwner: 'worker-a',
    now: () => now,
  };
  const worker = (leaseOwner: string) =>
    createCloudSchedules({ ...deps, leaseOwner });
  const engine = worker('worker-a');
  return {
    deps,
    engine,
    worker,
    session,
    faults,
    operations,
    firings,
    runs,
    starts,
    created,
    worktrees,
    schedules,
    at(iso: string) {
      now = new Date(iso);
    },
    later(ms: number) {
      now = new Date(now.getTime() + ms);
    },
    add(overrides: Partial<Schedule> = {}): Schedule {
      const row: Schedule = {
        scheduleId: randomUUID(),
        userId: 7,
        revision: 1,
        runOwner: 'personal',
        name: 'Morning digest',
        sourcePipelineId: 'pipeline-1',
        sourceRecordId: 'record-1',
        workflow: definition('digest'),
        trigger: cron('0 9 * * *', 'Europe/Paris'),
        runCondition: null,
        enabled: true,
        inputs: { topic: 'news' },
        destination: { kind: 'global' },
        updatedAt: new Date(now.getTime() - minutes(1)),
        armedRevision: null,
        nextFireAt: null,
        nextFireSlot: null,
        lastFiredSlot: null,
        firedThrough: null,
        leaseOwner: null,
        leaseExpiresAt: null,
        ...overrides,
      };
      schedules.set(row.scheduleId, row);
      return row;
    },
    async pass(...workers: ReturnType<typeof worker>[]) {
      const all = workers.length === 0 ? [engine] : workers;
      for (const each of all) await each.tick();
      for (const each of all) await each.drain();
    },
    async lastTry() {
      for (let n = 0; n < CLOUD_SCHEDULE_LAUNCH_ATTEMPTS_MAX; n += 1) {
        now = new Date(now.getTime() + minutes(31));
        await engine.drain();
      }
    },
    operationOf(scheduleId: string): Operation {
      const found = [...operations.values()].find(
        (operation) => operation.launch.scheduleId === scheduleId,
      );
      if (found === undefined) throw new Error('no operation');
      return found;
    },
  };
}

const definition = (name: string): Schedule['workflow'] => ({
  kind: 'definition',
  source: 'curated',
  definitionId: `curated:${name}`,
});
const snapshot = (
  document: string,
  packageDigest: string | null = null,
): Schedule['workflow'] => ({
  kind: 'snapshot',
  contentHash: sha256(document),
  packageDigest,
});
const cron = (
  expression: string,
  timeZone = 'UTC',
): PipelineScheduleTrigger => ({ kind: 'cron', expression, timeZone });
const once = (runAt: string): PipelineScheduleTrigger => ({
  kind: 'one_time',
  runAt,
  timeZone: 'UTC',
});
const into = (
  name: string,
  destination: Schedule['destination'],
): Partial<Schedule> => ({ workflow: definition(name), destination });
const hourly = cron('0 * * * *');

it.each<[string, string, string, string, string[]]>([
  [
    'wall-clock minutes of its zone',
    '0 9 * * *',
    'Europe/Paris',
    '2026-07-01T00:00Z',
    ['2026-07-01T09:00 07:00', '2026-07-02T09:00 07:00'],
  ],
  [
    'no minute the clocks skip',
    '30 2 * * *',
    'America/New_York',
    '2026-03-06T12:00Z',
    ['2026-03-07T02:30 07:30', '2026-03-09T02:30 06:30'],
  ],
  [
    'the hour after the skipped one',
    '0 * * * *',
    'Europe/Paris',
    '2026-03-29T00:30Z',
    ['2026-03-29T03:00 01:00', '2026-03-29T04:00 02:00'],
  ],
  [
    'a repeated minute once, at its first instant',
    '*/30 1 * * *',
    'America/New_York',
    '2026-11-01T04:00Z',
    [
      '2026-11-01T01:00 05:00',
      '2026-11-01T01:30 05:30',
      '2026-11-02T01:00 06:00',
    ],
  ],
  [
    'no repeated minute seen again within the repeat',
    '30 1 * * *',
    'America/New_York',
    '2026-11-01T06:10Z',
    ['2026-11-02T01:30 06:30'],
  ],
  [
    'the day of the month or of the week',
    '0 9 1 * 1',
    'UTC',
    '2026-06-01T00:00Z',
    ['2026-06-01T09:00 09:00', '2026-06-08T09:00 09:00'],
  ],
  [
    'Sunday as 7',
    '0 9 * * 7',
    'UTC',
    '2026-11-16T00:00Z',
    ['2026-11-22T09:00 09:00'],
  ],
  [
    'leap days',
    '0 0 29 2 *',
    'UTC',
    '2026-01-01T00:00Z',
    ['2028-02-29T00:00 00:00'],
  ],
  [
    'nothing for a bad expression',
    'not a cron',
    'UTC',
    '2026-01-01T00:00Z',
    [],
  ],
])('reads from a cron schedule %s', (_name, expression, zone, from, slots) => {
  let after = new Date(from);
  const read = slots.map(() => {
    const slot = nextCronSlot(expression, zone, after);
    if (slot === null) return null;
    after = slot.at;
    return `${slot.key} ${slot.at.toISOString().slice(11, 16)}`;
  });
  expect(read).toEqual(slots.map((slot) => `cron:${zone}:${slot}`));
  if (slots.length === 0)
    expect(nextCronSlot(expression, zone, after)).toBeNull();
});

it('gives a one-time schedule one slot, only while it is ahead', () => {
  const runAt = '2026-11-20T10:00:00.000Z';
  expect(nextScheduleSlot(once(runAt), new Date('2026-11-19'))).toEqual({
    key: `once:${runAt}`,
    at: new Date(runAt),
  });
  expect(nextScheduleSlot(once(runAt), new Date(runAt))).toBeNull();
});

it('starts each schedule once per slot, for its own owner, however many workers tick', async () => {
  const h = harness('2026-11-16T07:59:00.000Z');
  const mine = h.add();
  const team = h.add({ runOwner: `org:${ORG}` });
  const [a, b] = [h.worker('worker-a'), h.worker('worker-b')];
  await h.pass(a, b);
  expect(h.operations.size).toBe(0);
  h.at('2026-11-16T08:00:05.000Z');
  await h.pass(a, b, a);
  const slot = 'cron:Europe/Paris:2026-11-16T09:00';
  const origin = (sourceId: string) => ({
    kind: 'automation',
    sourceId,
    occurrenceKey: slot,
  });
  expect(h.firings.map(({ scheduleId }) => scheduleId)).toEqual([
    mine.scheduleId,
    team.scheduleId,
  ]);
  expect(h.starts).toEqual(
    [mine, team].map(({ scheduleId, runOwner }, index) => ({
      definitionId: 'curated:digest',
      owner: runOwner,
      inputs: { topic: 'news' },
      origin: origin(scheduleId),
      scheduleId,
      idempotencyKey: `cloud-schedule:${h.firings[index].id}`,
    })),
  );
  const operation = h.operationOf(mine.scheduleId);
  expect(operation).toMatchObject({
    receiptKey: `cloud-schedule:${sha256(JSON.stringify([mine.scheduleId, slot]))}`,
    status: 'completed',
    owner: { kind: 'principal', id: 'user:u-7' },
    origin: {
      ...origin(mine.scheduleId),
      context: {
        trigger: 'scheduled',
        timeZone: 'Europe/Paris',
        executionLocation: 'cloud',
      },
    },
    failure: null,
    record: {
      disposition: 'ran',
      gates: ['dedup', 'pause', 'owner'].map((gate) => ({
        gate,
        decision: 'passed',
      })),
      artifacts: [{ kind: 'pipelineExecution', id: h.firings[0]?.executionId }],
    },
  });
  expect(h.operationOf(team.scheduleId).owner).toEqual({
    kind: 'organization',
    id: ORG,
  });
  expect(mine).toMatchObject({
    lastFiredSlot: slot,
    nextFireSlot: 'cron:Europe/Paris:2026-11-17T09:00',
  });
});

it.each(['advance', 'firingInsert'] as const)(
  'neither loses nor repeats a slot when a worker dies at %s',
  async (fault) => {
    const h = harness();
    const schedule = h.add();
    h.faults[fault] = 1;
    await h.engine.tick();
    expect(schedule).toMatchObject({
      lastFiredSlot: null,
      firedThrough: new Date('2026-11-16T08:00:00.000Z'),
    });
    schedule.leaseOwner = 'worker-a';
    schedule.leaseExpiresAt = new Date(
      h.deps.now().getTime() + CLOUD_SCHEDULE_LEASE_MS,
    );
    const b = h.worker('worker-b');
    await b.tick();
    expect(schedule.lastFiredSlot).toBeNull();
    h.later(CLOUD_SCHEDULE_LEASE_MS);
    await h.pass(b);
    expect(h.operations.size).toBe(1);
    expect(h.firings).toHaveLength(1);
    expect(h.starts).toHaveLength(1);
    expect(schedule.lastFiredSlot).toBe('cron:Europe/Paris:2026-11-16T09:00');
  },
);

it('restores a slot whose schedule changed before the lost write was repeated', async () => {
  const h = harness();
  const schedule = h.add();
  h.faults.firingInsert = 1;
  await h.engine.tick();
  schedule.revision += 1;
  expect(await h.engine.sweep()).toBe(0);
  h.later(CLOUD_SCHEDULE_ORPHAN_GRACE_MS);
  expect(await h.engine.sweep()).toBe(1);
  expect(h.firings).toHaveLength(1);
});

it.each<
  [
    string,
    Partial<Schedule>,
    (string | { savedAt: string })[],
    string[],
    string | null,
  ]
>([
  [
    'a slot due just before it was saved',
    { trigger: hourly, updatedAt: new Date('2026-11-16T07:59:50Z') },
    ['2026-11-16T08:00:20Z'],
    ['2026-11-16T08:00 scheduled'],
    '2026-11-16T09:00',
  ],
  [
    'no slot from before the cloud had it',
    { trigger: hourly, updatedAt: new Date('2026-11-01T12:00:00Z') },
    ['2026-11-16T08:30:20Z'],
    [],
    '2026-11-16T09:00',
  ],
  [
    'slots missed while nothing ran once',
    { trigger: hourly, updatedAt: new Date('2026-11-16T04:59:00Z') },
    ['2026-11-16T05:00:30Z', '2026-11-16T08:30:00Z'],
    ['2026-11-16T05:00 scheduled', '2026-11-16T06:00 catch_up'],
    '2026-11-16T09:00',
  ],
  [
    'a one-time schedule once, also when saved again',
    {
      trigger: once('2026-11-16T10:00:00.000Z'),
      updatedAt: new Date('2026-11-16T09:00:00Z'),
    },
    [
      '2026-11-16T09:59:00Z',
      '2026-11-16T10:00:10Z',
      { savedAt: '2026-11-16T09:59:30Z' },
      '2026-11-16T10:01:10Z',
    ],
    ['2026-11-16T10:00 scheduled'],
    null,
  ],
  [
    'no slot the desktop fired before the move, also when saved again',
    {
      trigger: hourly,
      updatedAt: new Date('2026-11-16T08:59:57Z'),
      firedThrough: new Date('2026-11-16T09:00:00Z'),
    },
    [
      '2026-11-16T08:59:58Z',
      { savedAt: '2026-11-16T08:59:59Z' },
      '2026-11-16T09:00:30Z',
      '2026-11-16T10:00:05Z',
    ],
    ['2026-11-16T10:00 scheduled'],
    '2026-11-16T11:00',
  ],
  [
    'no one-time schedule the desktop already fired',
    {
      trigger: once('2026-11-16T09:00:00.000Z'),
      updatedAt: new Date('2026-11-16T08:59:58Z'),
      firedThrough: new Date('2026-11-16T09:00:00Z'),
    },
    ['2026-11-16T09:00:20Z'],
    [],
    null,
  ],
])('fires %s', async (_name, overrides, steps, fired, next) => {
  expect(CLOUD_SCHEDULE_ARM_GRACE_MS).toBeLessThanOrEqual(minutes(5));
  const h = harness();
  const schedule = h.add(overrides);
  for (const step of steps)
    if (typeof step === 'string') {
      h.at(step);
      await h.pass();
    } else {
      schedule.revision += 1;
      schedule.updatedAt = new Date(step.savedAt);
    }
  expect(
    h.firings.map(
      ({ launch }) => `${launch?.slot.at.slice(0, 16)} ${launch?.trigger}`,
    ),
  ).toEqual(fired);
  expect(schedule.nextFireSlot).toBe(next && `cron:UTC:${next}`);
});

it('records nothing while cloud workflows are off for the person, and moves on', async () => {
  const h = harness();
  h.faults.disabled = true;
  const schedule = h.add();
  await h.pass();
  expect(h.operations.size).toBe(0);
  expect(schedule.nextFireSlot).toBe('cron:Europe/Paris:2026-11-17T09:00');
});

it.each<[string, Partial<Schedule>, object | undefined]>([
  ['nowhere in particular', {}, undefined],
  [
    'in its project',
    into('tidy', { kind: 'project', workspaceId: PROJECT }),
    { projectId: PROJECT },
  ],
  [
    'in its task',
    into('review', { kind: 'task', workspaceId: PROJECT, taskId: WORKTREE }),
    { projectId: PROJECT, worktreeId: WORKTREE },
  ],
  [
    'in the project of its Cowork task',
    into('tidy', {
      kind: 'task',
      workspaceId: COWORK,
      taskId: 'task-in-cowork',
    }),
    { projectId: COWORK },
  ],
])('runs %s', async (_name, overrides, place) => {
  const h = harness();
  h.add(overrides);
  await h.pass();
  expect(h.starts).toHaveLength(1);
  expect(h.starts[0]?.place).toEqual(place);
});

it('runs a converted chat automation from its pinned copy', async () => {
  const h = harness();
  const inputs = { project_id: COWORK, prompt: 'Summarize yesterday' };
  h.add({ workflow: snapshot(CHAT_AUTOMATION), inputs });
  await h.pass();
  expect(h.starts).toMatchObject([
    {
      definitionId: workflowSnapshotDefinitionId({
        userExternalId: 'u-7',
        sourcePipelineId: 'pipeline-1',
        contentHash: sha256(CHAT_AUTOMATION),
      }),
      inputs,
    },
  ]);
});

it.each<['succeeded' | 'failed' | 'pending', string]>([
  ['succeeded', 'launched'],
  ['failed', 'refused'],
  ['pending', 'refused'],
])(
  'makes a new worktree once and waits for it: setup %s ends %s',
  async (setup, status) => {
    const h = harness();
    const { scheduleId } = h.add({
      destination: {
        kind: 'new_worktree',
        workspaceId: PROJECT,
        baseWorktreeId: BASE_WORKTREE,
      },
      workflow: definition('review'),
    });
    await h.pass();
    const worktreeId = h.firings[0]?.worktreeId ?? '';
    const worktree = h.worktrees.get(worktreeId);
    if (worktree === undefined) throw new Error('no worktree');
    for (const state of ['pending', 'ready'] as const) {
      worktree.state = state;
      h.later(20_000);
      await h.pass();
      expect(h.firings).toMatchObject([{ status: 'waiting' }]);
    }
    worktree.setup = setup;
    h.later(
      setup === 'pending'
        ? CLOUD_SCHEDULE_WORKTREE_WAIT_MS + minutes(1)
        : 20_000,
    );
    await h.pass();
    expect(h.firings[0]?.status).toBe(status);
    expect(h.created).toEqual([BASE_WORKTREE]);
    expect(h.starts.map((start) => start.place)).toEqual(
      status === 'launched' ? [{ projectId: PROJECT, worktreeId }] : [],
    );
    if (status === 'refused')
      expect(h.operationOf(scheduleId).failure?.code).toBe(
        'core.pipeline.targetUnavailable',
      );
  },
);

type Harness = ReturnType<typeof harness>;
const noTarget = {
  gate: 'executionContext',
  failureCode: 'core.pipeline.targetUnavailable',
};
it.each<
  [
    string,
    'skipped' | 'refused',
    object,
    Partial<Schedule>,
    ((h: Harness, schedule: Schedule) => unknown)?,
  ]
>([
  [
    'was deleted',
    'skipped',
    { gate: 'pause' },
    {},
    (h, { scheduleId }) => h.schedules.delete(scheduleId),
  ],
  [
    'was turned off',
    'skipped',
    { gate: 'pause' },
    {},
    (_h, schedule) => (schedule.enabled = false),
  ],
  [
    'moved to another workflow',
    'skipped',
    { gate: 'pause' },
    { workflow: snapshot('gone') },
    (_h, schedule) => (schedule.revision += 1),
  ],
  [
    'is still running, also for an earlier owner',
    'skipped',
    { gate: 'busyTarget' },
    { runOwner: `org:${ORG}` },
    (h, { scheduleId }) =>
      h.runs.set('cloud-schedule:earlier', {
        id: MISSING,
        scheduleId,
        active: true,
        admitted: true,
        abandoned: false,
      }),
  ],
  [
    'has an If command',
    'refused',
    { gate: 'commandGate' },
    { runCondition: 'test -f ready' },
  ],
  [
    'belongs to an organization the person left',
    'refused',
    { gate: 'owner' },
    { runOwner: `org:${MISSING}` },
  ],
  [
    "belongs to a person who can't start runs",
    'refused',
    { gate: 'owner' },
    {},
    (h) => (h.faults.signedOut = true),
  ],
  [
    'uses a curated Orchestrator workflow',
    'refused',
    {
      gate: 'executionContext',
      message: expect.stringContaining('uses a Bot'),
    },
    { workflow: definition('advisor') },
  ],
  [
    'uses an Orchestrator workflow snapshot',
    'refused',
    {
      gate: 'executionContext',
      message: expect.stringContaining('uses a Bot'),
    },
    { workflow: snapshot(ORCHESTRATOR_AUTOMATION) },
  ],
  [
    'needs a package',
    'refused',
    { failureCode: 'core.pipeline.sourceUnavailable' },
    { workflow: snapshot(CHAT_AUTOMATION, `pp:v1:${'A'.repeat(43)}`) },
  ],
  [
    'is refused by the run service',
    'refused',
    { failureCode: 'core.pipeline.cloudRunRefused' },
    {},
    (h) => (h.faults.refuse = true),
  ],
  [
    "names a desktop's project",
    'refused',
    noTarget,
    { destination: { kind: 'project', workspaceId: 'desktop-workspace-1' } },
  ],
  [
    "names another owner's project",
    'refused',
    noTarget,
    {
      destination: { kind: 'project', workspaceId: PROJECT },
      workflow: definition('tidy'),
      runOwner: `org:${ORG}`,
    },
  ],
  [
    'names one repository of a project',
    'refused',
    noTarget,
    into('tidy', {
      kind: 'project',
      workspaceId: PROJECT,
      repoId: 'repo-1',
    }),
  ],
  [
    'wants a new worktree in a Cowork project',
    'refused',
    noTarget,
    into('review', { kind: 'new_worktree', workspaceId: COWORK }),
  ],
  [
    "wants a new worktree based on a desktop's task",
    'refused',
    noTarget,
    into('review', {
      kind: 'new_worktree',
      workspaceId: PROJECT,
      baseWorktreeId: 'desktop-task-1',
    }),
  ],
  [
    'names a missing task',
    'refused',
    noTarget,
    into('review', { kind: 'task', workspaceId: PROJECT, taskId: MISSING }),
  ],
  [
    'needs a project it does not name',
    'refused',
    noTarget,
    { workflow: definition('review') },
  ],
])(
  'starts nothing for a schedule that %s, and records it %s',
  async (_name, status, why, overrides, ...change) => {
    const h = harness();
    const schedule = h.add(overrides);
    await h.engine.tick();
    change[0]?.(h, schedule);
    await h.engine.drain();
    expect(h.starts).toEqual([]);
    expect(h.firings).toMatchObject([{ status, ...why }]);
    const { record, failure } = h.operationOf(schedule.scheduleId);
    expect(record?.disposition).toBe(status);
    const gate = h.firings[0]?.gate;
    if (gate)
      expect(record?.gates).toContainEqual(
        expect.objectContaining({ gate, decision: status }),
      );
    if (status === 'refused')
      expect(failure?.code).toBe(
        h.firings[0]?.failureCode ?? `core.initiatedWork.gate.${gate}`,
      );
  },
);

it('retries a failing start later, and gives up after its last try', async () => {
  const h = harness();
  const { scheduleId } = h.add();
  h.faults.start = CLOUD_SCHEDULE_LAUNCH_ATTEMPTS_MAX;
  await h.pass();
  await h.engine.drain();
  expect(h.firings).toMatchObject([
    {
      status: 'waiting',
      attempts: 1,
      nextAttemptAt: new Date(h.deps.now().getTime() + 30_000),
    },
  ]);
  h.later(30_000);
  await h.engine.drain();
  expect(h.firings).toMatchObject([
    {
      status: 'waiting',
      attempts: 2,
      nextAttemptAt: new Date(h.deps.now().getTime() + 60_000),
    },
  ]);
  await h.lastTry();
  expect(h.firings).toMatchObject([{ status: 'failed' }]);
  expect(h.operationOf(scheduleId).failure?.code).toBe(
    'core.initiatedWork.run.failed',
  );
});

it('runs one of its pending slots at a time, however many workers drain', async () => {
  const h = harness();
  h.add({ trigger: cron('* * * * *') });
  for (let slot = 0; slot < 3; slot += 1) {
    await h.engine.tick();
    h.later(minutes(1));
  }
  const workers = [h.worker('worker-a'), h.worker('worker-b')];
  for (let round = 0; round < 3; round += 1)
    await Promise.all(workers.map((worker) => worker.drain()));
  expect(h.runs.size).toBe(1);
  expect(h.starts).toHaveLength(1);
  expect(h.firings.map(({ status }) => status)).toEqual([
    'launched',
    'skipped',
    'skipped',
  ]);
});

it('sends a start whose admission was lost again, even once the schedule is off', async () => {
  const h = harness();
  const schedule = h.add();
  h.faults.admission = 1;
  await h.pass();
  expect(h.firings).toMatchObject([{ status: 'waiting', attempts: 1 }]);
  schedule.enabled = false;
  h.later(31_000);
  await h.engine.drain();
  const [run] = h.runs.values();
  expect(h.runs.size).toBe(1);
  expect(run?.admitted).toBe(true);
  expect(h.starts).toHaveLength(2);
  expect(h.starts[1]).toEqual(h.starts[0]);
  expect(h.firings).toMatchObject([
    { status: 'launched', executionId: run?.id },
  ]);
});

it.each(['refuse', 'signedOut'] as const)(
  "cancels a run that can't be admitted (%s), so the next slots still run",
  async (fault) => {
    const h = harness();
    h.add({ trigger: hourly });
    h.faults.admission = 1;
    await h.pass();
    h.faults[fault] = true;
    h.later(31_000);
    await h.engine.drain();
    expect(h.firings).toMatchObject([{ status: 'waiting', attempts: 2 }]);
    await h.lastTry();
    expect(h.firings).toMatchObject([{ status: 'failed' }]);
    expect([...h.runs.values()]).toMatchObject([{ active: false }]);
    h.faults[fault] = false;
    h.at('2026-11-16T13:00:05.000Z');
    await h.pass();
    expect(h.firings.at(-1)).toMatchObject({ status: 'launched' });
  },
);

it('fails a slot whose run was cancelled before the slot was settled', async () => {
  const h = harness();
  h.add();
  h.faults.admission = 1;
  await h.pass();
  for (const run of h.runs.values())
    Object.assign(run, { active: false, abandoned: true });
  h.later(31_000);
  await h.engine.drain();
  expect(h.firings).toMatchObject([{ status: 'failed' }]);
  expect(h.starts).toHaveLength(1);
});

it('keeps the run a dead worker started, starting nothing twice, even once the schedule is off', async () => {
  const h = harness();
  const schedule = h.add();
  await h.engine.tick();
  const [firing] = await h.deps.store.claimFirings({
    now: h.deps.now(),
    leaseUntil: new Date(
      h.deps.now().getTime() + CLOUD_SCHEDULE_LAUNCH_LEASE_MS,
    ),
    limit: 1,
  });
  await h.deps.start(h.session(7), {
    definitionId: 'curated:digest',
    owner: 'personal',
    inputs: {},
    origin: { kind: 'automation', sourceId: schedule.scheduleId },
    idempotencyKey: cloudScheduleStartKey(firing?.id ?? ''),
  });
  schedule.enabled = false;
  h.later(CLOUD_SCHEDULE_LAUNCH_LEASE_MS);
  await h.engine.drain();
  expect(h.firings).toMatchObject([{ status: 'launched' }]);
  expect(h.runs.size).toBe(1);
  expect(h.starts).toHaveLength(1);
  expect(h.operationOf(schedule.scheduleId).record?.disposition).toBe('ran');
});

it('ticks until shutdown, and a failed tick never stops it', async () => {
  const controller = new AbortController();
  const logged: string[] = [];
  let ticks = 0;
  let sleeps = 0;
  await runCloudScheduleLoop({
    signal: controller.signal,
    intervalMs: 20_000,
    logger: standIn({
      info: (event: string) => logged.push(event),
      warn: () => undefined,
      error: (event: string) => logged.push(event),
      debug: () => undefined,
    }),
    async drain() {
      ticks += 1;
      if (ticks === 1) throw new Error('database unavailable');
      return { fired: 1, launched: 1, swept: 0 };
    },
    async sleep(): Promise<void> {
      sleeps += 1;
      if (sleeps > 2) throw new Error('Sleep after shutdown');
      if (sleeps === 2) controller.abort();
    },
  });
  expect(ticks).toBe(2);
  expect(logged).toEqual([
    'cloud_schedules.loop_error',
    'cloud_schedules.drained',
  ]);
});
