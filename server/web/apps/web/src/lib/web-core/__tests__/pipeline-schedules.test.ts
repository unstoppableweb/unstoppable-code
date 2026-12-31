jest.mock('@/lib/prisma', () => ({ prisma: {} }));

import { createHash, randomUUID } from 'node:crypto';
import {
  PIPELINE_SCHEDULE_MAX_PER_USER,
  PipelineScheduleResultSchema,
  type PipelineScheduleCreateParams,
  type PipelineScheduleWorkflowInput,
} from '@canopy/protocol/canopy-core';
import {
  createCloudRunDefinitionGet,
  type CloudRunDefinitionRow,
} from '../cloud-run-definitions';
import {
  createPipelineScheduleService,
  type PipelineScheduleRow,
  type PipelineScheduleStore,
} from '../pipeline-schedules';
import { outcome, webCoreTestSession } from './outcome';

const ORG_A = '00000000-0000-4000-8000-00000000000a';
const ORG_B = '00000000-0000-4000-8000-00000000000b';
const DOCUMENT = `name: Hello
scope: global
on: dispatch
jobs:
  hello:
    steps:
      - run: echo hello
`;
const ORCHESTRATOR = `name: Advisor check-in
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
const SHARED: PipelineScheduleWorkflowInput = {
  kind: 'definition',
  source: 'shared',
  definitionId: 'shared:canopy-cloud:00000000-0000-4000-8000-0000000000f1',
};
const CURATED: PipelineScheduleWorkflowInput = {
  kind: 'definition',
  source: 'curated',
  definitionId: 'curated:hello',
};

const sha256 = (text: string): string =>
  createHash('sha256').update(text, 'utf8').digest('hex');
const snapshot = (document: string) => ({
  kind: 'snapshot' as const,
  document,
  contentHash: sha256(document),
  packageDigest: null,
});
const meta = () => ({ _meta: { idempotencyKey: randomUUID() } });
const create = (
  overrides: Partial<PipelineScheduleCreateParams> = {},
): PipelineScheduleCreateParams => ({
  owner: 'personal',
  name: 'Morning digest',
  sourcePipelineId: 'pipeline-1',
  sourceRecordId: `record-${randomUUID()}`,
  workflow: snapshot(DOCUMENT),
  trigger: {
    kind: 'cron',
    expression: '0 9 * * 1-5',
    timeZone: 'Europe/Paris',
  },
  enabled: true,
  inputs: { project_id: 'p-1' },
  destination: { kind: 'global' },
  ...meta(),
  ...overrides,
});

const base = webCoreTestSession(1);
const me = {
  ...base,
  user: { ...base.user, organizationExternalIds: [ORG_A] },
};
const other = webCoreTestSession(2);

function harness() {
  const rows = new Map<string, PipelineScheduleRow>();
  const answers = new Map<string, unknown>();
  const world = { enabled: true, readable: true, count: 0 };
  let clock = Date.UTC(2026, 10, 10);
  const tick = (): Date => new Date((clock += 1000));
  const pin = (workflow: PipelineScheduleWorkflowInput) => {
    if (workflow.kind === 'definition') return workflow;
    const { document: _document, ...pinned } = workflow;
    return pinned;
  };
  const mine = (userId: number, scheduleId: string) => {
    const row = rows.get(scheduleId);
    return row?.userId === userId ? row : null;
  };
  const holder = (userId: number, sourceRecordId: string) =>
    [...rows.values()].find(
      (row) => row.userId === userId && row.sourceRecordId === sourceRecordId,
    )?.scheduleId ?? null;
  const save = (row: PipelineScheduleRow): PipelineScheduleRow => {
    rows.set(row.scheduleId, row);
    return row;
  };
  const store: PipelineScheduleStore<null> = {
    count: async () => world.count,
    create: async (_tx, { workflow, ...input }) => {
      const taken = holder(input.userId, input.sourceRecordId);
      if (taken !== null) return { taken };
      const now = tick();
      return save({
        ...input,
        scheduleId: randomUUID(),
        revision: 1,
        workflow: pin(workflow),
        createdAt: now,
        updatedAt: now,
      });
    },
    findBySourceRecord: async (userId, record) => holder(userId, record),
    get: async (userId, scheduleId) => mine(userId, scheduleId),
    list: async (userId, filter, after, limit) =>
      [...rows.values()]
        .filter(
          (row) =>
            row.userId === userId &&
            row.sourcePipelineId ===
              (filter.sourcePipelineId ?? row.sourcePipelineId) &&
            row.runOwner === (filter.runOwner ?? row.runOwner) &&
            row.createdAt > (after?.createdAt ?? new Date(0)),
        )
        .slice(0, limit),
    update: async (
      _tx,
      userId,
      scheduleId,
      expected,
      { workflow, ...change },
    ) => {
      const row = mine(userId, scheduleId);
      if (row === null) return null;
      if (row.revision !== expected) return 'conflict';
      return save({
        ...row,
        ...change,
        ...(workflow && { workflow: pin(workflow) }),
        revision: row.revision + 1,
        updatedAt: tick(),
      });
    },
    delete: async (_tx, userId, scheduleId, expected) => {
      const row = mine(userId, scheduleId);
      if (row === null) return null;
      if (row.revision !== (expected ?? row.revision)) return 'conflict';
      rows.delete(scheduleId);
      return row;
    },
  };
  const definition = (
    owner: CloudRunDefinitionRow['owner'],
  ): CloudRunDefinitionRow => ({
    rawPipeline: DOCUMENT,
    name: 'Hello',
    description: '',
    icon: '',
    owner,
    readable: world.readable,
    packageDigest: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  });
  const service = createPipelineScheduleService({
    store,
    definitions: createCloudRunDefinitionGet({
      shared: async () =>
        definition({ type: 'organization', id: ORG_A, name: 'A' }),
      curated: async () => definition({ type: 'system' }),
    }),
    enabled: async () => world.enabled,
    idempotent: async (session, operation, key, _params, run) => {
      const id = `${session.principalId}:${operation.name}:${key}`;
      if (!answers.has(id)) answers.set(id, await run(null));
      return PipelineScheduleResultSchema.parse(answers.get(id));
    },
  });
  return { rows, world, service };
}

const refused = (kind: string, code?: string, details?: unknown) => ({
  ok: false,
  error: {
    kind,
    ...(code && { code: `core.pipeline.schedule.${code}` }),
    ...(details !== undefined && { details }),
  },
});

describe('cloud workflow schedules', () => {
  it('answer nothing while cloud pipelines are off', async () => {
    const { service, rows, world } = harness();
    const { schedule } = await service.create(me, create());
    world.enabled = false;
    const { scheduleId } = schedule;
    for (const attempt of [
      () => service.create(me, create()),
      () => service.list(me, {}),
      () => service.get(me, { scheduleId }),
      () => service.update(me, { scheduleId, expectedRevision: 1, ...meta() }),
      () => service.delete(me, { scheduleId, ...meta() }),
    ])
      expect(await outcome<unknown>(attempt())).toMatchObject(
        refused('capability_unavailable'),
      );
    expect([...rows.values()]).toMatchObject([{ scheduleId, revision: 1 }]);
  });

  it.each<[string, object, Partial<PipelineScheduleCreateParams>, object]>([
    [
      'for an organization the caller is not in',
      {},
      { owner: `org:${ORG_B}` },
      refused('permission_denied', 'ownerDenied'),
    ],
    [
      'of a workflow its owner can’t read',
      {},
      { workflow: SHARED },
      refused('failed_precondition', 'workflowUnavailable'),
    ],
    [
      'of a workflow the caller can’t read',
      { readable: false },
      { owner: `org:${ORG_A}`, workflow: SHARED },
      refused('failed_precondition', 'workflowUnavailable'),
    ],
    [
      'of a workflow from another source than it names',
      {},
      { workflow: { ...SHARED, source: 'curated' } },
      refused('invalid_argument'),
    ],
    [
      'of a document that doesn’t match its hash',
      {},
      { workflow: { ...snapshot(DOCUMENT), contentHash: sha256('else') } },
      refused('invalid_argument', 'digestMismatch'),
    ],
    [
      'of an Orchestrator workflow, which only runs on a desktop',
      {},
      { workflow: snapshot(ORCHESTRATOR) },
      refused('failed_precondition', 'workflowUnavailable', {
        reason: 'orchestrator',
      }),
    ],
    [
      'past the limit for one person',
      { count: PIPELINE_SCHEDULE_MAX_PER_USER },
      {},
      refused('resource_exhausted', 'limitReached'),
    ],
  ])('refuse one %s', async (_case, change, params, refusal) => {
    const { service, rows, world } = harness();
    Object.assign(world, change);
    expect(await outcome(service.create(me, create(params)))).toMatchObject(
      refusal,
    );
    expect(rows.size).toBe(0);
  });

  it('are kept one per desktop record, several per workflow, and created once per key', async () => {
    const { service, rows } = harness();
    const params = create();
    const first = await service.create(me, params);
    expect(first.schedule).toMatchObject({
      revision: 1,
      sourcePipelineId: 'pipeline-1',
      workflow: { kind: 'snapshot', contentHash: sha256(DOCUMENT) },
    });
    expect(await service.create(me, params)).toEqual(first);
    const second = await service.create(
      me,
      create({
        trigger: {
          kind: 'one_time',
          runAt: '2026-12-01T08:00:00.000Z',
          timeZone: 'America/New_York',
        },
      }),
    );
    const { scheduleId, sourceRecordId } = first.schedule;
    expect(
      await outcome(service.create(me, create({ sourceRecordId }))),
    ).toMatchObject(
      refused('already_exists', 'sourceRecordTaken', { scheduleId }),
    );
    const listed = await service.list(me, { sourcePipelineId: 'pipeline-1' });
    expect(listed.schedules).toEqual([first.schedule, second.schedule]);
    expect(JSON.stringify(listed)).not.toContain('echo hello');
    expect(rows.size).toBe(2);
  });

  it('are listed a page at a time, to their owner only', async () => {
    const { service } = harness();
    const ids: string[] = [];
    for (let index = 0; index < 3; index++)
      ids.push((await service.create(me, create())).schedule.scheduleId);
    const page = await service.list(me, { limit: 2 });
    const rest = await service.list(me, {
      limit: 2,
      cursor: page.nextCursor ?? undefined,
    });
    expect(
      [page, rest].map(({ schedules }) =>
        schedules.map(({ scheduleId }) => scheduleId),
      ),
    ).toEqual([ids.slice(0, 2), ids.slice(2)]);
    expect(rest.nextCursor).toBeNull();
    expect(await outcome(service.list(me, { cursor: 'nope' }))).toMatchObject(
      refused('invalid_argument'),
    );
    expect((await service.list(other, {})).schedules).toEqual([]);
  });

  it('keep a shared workflow only for an owner that can read it', async () => {
    const { service } = harness();
    expect(
      (await service.create(me, create({ workflow: CURATED }))).schedule
        .workflow,
    ).toEqual(CURATED);
    const { schedule } = await service.create(
      me,
      create({ owner: `org:${ORG_A}`, workflow: SHARED }),
    );
    expect(schedule.workflow).toEqual(SHARED);
    const move = (owner: string) =>
      outcome(
        service.update(me, {
          scheduleId: schedule.scheduleId,
          expectedRevision: 1,
          owner,
          ...meta(),
        }),
      );
    expect(await move('personal')).toMatchObject(
      refused('failed_precondition', 'workflowUnavailable'),
    );
    expect(await move(`org:${ORG_B}`)).toMatchObject(
      refused('permission_denied', 'ownerDenied'),
    );
  });

  it('change and go only for their owner, at the revision read', async () => {
    const { service, rows } = harness();
    const { schedule } = await service.create(me, create());
    const { scheduleId } = schedule;
    const saved = snapshot(`${DOCUMENT}      - run: echo again\n`);
    const change = {
      scheduleId,
      expectedRevision: 1,
      name: 'Evening digest',
      enabled: false,
      runCondition: 'test -f ready',
      trigger: {
        kind: 'cron' as const,
        expression: '30 7 * * *',
        timeZone: 'UTC',
      },
      inputs: { project_id: 'p-2' },
      workflow: saved,
    };
    const conflict = refused('conflict', 'revisionConflict');
    const notFound = refused('not_found', 'notFound');
    for (const [attempt, refusal] of [
      [() => service.get(other, { scheduleId }), notFound],
      [() => service.update(other, { ...change, ...meta() }), notFound],
      [() => service.delete(other, { scheduleId, ...meta() }), notFound],
      [
        () => service.update(me, { ...change, expectedRevision: 2, ...meta() }),
        conflict,
      ],
      [
        () =>
          service.delete(me, { scheduleId, expectedRevision: 2, ...meta() }),
        conflict,
      ],
    ] as const)
      expect(await outcome<unknown>(attempt())).toMatchObject(refusal);

    const updated = await service.update(me, { ...change, ...meta() });
    expect(updated.schedule).toMatchObject({
      revision: 2,
      name: 'Evening digest',
      enabled: false,
      runCondition: 'test -f ready',
      trigger: change.trigger,
      inputs: change.inputs,
      workflow: { contentHash: sha256(`${DOCUMENT}      - run: echo again\n`) },
    });
    const goodbye = { scheduleId, ...meta() };
    expect(await service.delete(me, goodbye)).toEqual(updated);
    expect(await service.delete(me, goodbye)).toEqual(updated);
    expect(rows.size).toBe(0);
    expect(await outcome(service.get(me, { scheduleId }))).toMatchObject(
      notFound,
    );
  });

  it('keep the slot a desktop fired before the move, telling only clients at revision 2', async () => {
    const { service, rows } = harness();
    const firedThrough = '2026-11-16T08:00:00.000Z';
    const { schedule } = await service.create(
      me,
      create({ firedThrough, revision: 2 }),
    );
    expect(schedule).toMatchObject({
      firedThrough,
      runDefinitionId: expect.stringMatching(
        new RegExp(`^workflow-snapshot:[0-9a-f]{64}:${sha256(DOCUMENT)}$`),
      ),
    });
    const { scheduleId } = schedule;
    const plain = await service.get(me, { scheduleId });
    expect(plain.schedule).not.toHaveProperty('firedThrough');
    expect(plain.schedule).not.toHaveProperty('runDefinitionId');
    expect(
      (await service.create(me, create({ revision: 2 }))).schedule.firedThrough,
    ).toBeNull();

    const later = '2026-11-16T09:00:00.000Z';
    const row = rows.get(scheduleId);
    if (row) rows.set(scheduleId, { ...row, firedThrough: new Date(later) });
    const goodbye = { scheduleId, revision: 2 as const, ...meta() };
    for (let attempt = 0; attempt < 2; attempt++)
      expect((await service.delete(me, goodbye)).schedule.firedThrough).toBe(
        later,
      );
  });
});
