// CAN-6183 (plan CP-71): the web core stores cloud workflow schedules, one
// per desktop record and several per workflow, for owners the caller may act
// for, pinned to a definition readable for that owner or to an uploaded
// snapshot, and answers a deleted schedule so a desktop can rebuild its local
// record from it. The records are an in-memory store with the Prisma store's
// semantics; definition reads go through the real owner policy.
jest.mock('@/lib/prisma', () => ({ prisma: {} }));

import { createHash, randomUUID } from 'node:crypto';
import {
  PipelineScheduleResultSchema,
  type PipelineScheduleCreateParams,
  type PipelineScheduleWorkflowInput,
} from '@canopy/protocol/canopy-core';
import type { ResourceOwner } from '@canopy/protocol/resource-owner';
import {
  createCloudRunDefinitionGet,
  type CloudRunDefinitionRow,
} from '../cloud-run-definitions';
import {
  createPipelineScheduleService,
  type PipelineScheduleIdempotency,
  type PipelineScheduleRow,
  type PipelineScheduleStore,
} from '../pipeline-schedules';
import { outcome, webCoreTestSession } from './outcome';

const ORG_A = '00000000-0000-4000-8000-00000000000a';
const ORG_B = '00000000-0000-4000-8000-00000000000b';
const SHARED_ID = '00000000-0000-4000-8000-0000000000f1';
const DIGEST = `pp:v1:${'A'.repeat(43)}`;

const DOCUMENT = `name: Hello
scope: global
on: dispatch
jobs:
  hello:
    steps:
      - run: echo hello
`;

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** An in-memory store with the Prisma store's semantics. */
function memoryStore(): PipelineScheduleStore<null> & {
  readonly rows: Map<string, PipelineScheduleRow>;
  readonly snapshots: Map<string, string>;
} {
  const rows = new Map<string, PipelineScheduleRow>();
  const snapshots = new Map<string, string>();
  let clock = 0;
  const tick = (): Date => new Date(Date.UTC(2026, 10, 10) + ++clock * 1000);
  const pin = (userId: number, workflow: PipelineScheduleWorkflowInput) => {
    if (workflow.kind === 'definition') return workflow;
    snapshots.set(
      `${userId}:${workflow.contentHash}:${workflow.packageDigest}`,
      workflow.document,
    );
    return {
      kind: 'snapshot' as const,
      contentHash: workflow.contentHash,
      packageDigest: workflow.packageDigest,
    };
  };
  const dropUnpinned = () => {
    for (const key of [...snapshots.keys()]) {
      const pinned = [...rows.values()].some(
        (row) =>
          row.workflow.kind === 'snapshot' &&
          key ===
            `${row.userId}:${row.workflow.contentHash}:${row.workflow.packageDigest}`,
      );
      if (!pinned) snapshots.delete(key);
    }
  };
  return {
    rows,
    snapshots,
    async count(_tx, userId) {
      return [...rows.values()].filter((row) => row.userId === userId).length;
    },
    async create(_tx, input) {
      const taken = [...rows.values()].find(
        (row) =>
          row.userId === input.userId &&
          row.sourceRecordId === input.sourceRecordId,
      );
      if (taken) return { taken: taken.scheduleId };
      const now = tick();
      const row: PipelineScheduleRow = {
        scheduleId: randomUUID(),
        userId: input.userId,
        revision: 1,
        runOwner: input.runOwner,
        name: input.name,
        sourcePipelineId: input.sourcePipelineId,
        sourceRecordId: input.sourceRecordId,
        workflow: pin(input.userId, input.workflow),
        trigger: input.trigger,
        runCondition: input.runCondition,
        enabled: input.enabled,
        inputs: { ...input.inputs },
        destination: input.destination,
        createdAt: now,
        updatedAt: now,
        firedThrough: input.firedThrough,
      };
      rows.set(row.scheduleId, row);
      return row;
    },
    async findBySourceRecord(userId, sourceRecordId) {
      return (
        [...rows.values()].find(
          (row) =>
            row.userId === userId && row.sourceRecordId === sourceRecordId,
        )?.scheduleId ?? null
      );
    },
    async get(userId, scheduleId) {
      const row = rows.get(scheduleId);
      return row && row.userId === userId ? row : null;
    },
    async list(userId, filter, after, limit) {
      return [...rows.values()]
        .filter(
          (row) =>
            row.userId === userId &&
            (filter.sourcePipelineId === undefined ||
              row.sourcePipelineId === filter.sourcePipelineId) &&
            (filter.sourceRecordId === undefined ||
              row.sourceRecordId === filter.sourceRecordId) &&
            (filter.runOwner === undefined || row.runOwner === filter.runOwner),
        )
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
        .filter(
          (row) =>
            after === null ||
            row.createdAt > after.createdAt ||
            (row.createdAt.getTime() === after.createdAt.getTime() &&
              row.scheduleId > after.scheduleId),
        )
        .slice(0, limit);
    },
    async update(_tx, userId, scheduleId, expectedRevision, change) {
      const row = rows.get(scheduleId);
      if (!row || row.userId !== userId) return null;
      if (row.revision !== expectedRevision) return 'conflict';
      const next: PipelineScheduleRow = {
        ...row,
        ...(change.runOwner === undefined ? {} : { runOwner: change.runOwner }),
        ...(change.name === undefined ? {} : { name: change.name }),
        ...(change.workflow === undefined
          ? {}
          : { workflow: pin(userId, change.workflow) }),
        ...(change.trigger === undefined ? {} : { trigger: change.trigger }),
        ...(change.runCondition === undefined
          ? {}
          : { runCondition: change.runCondition }),
        ...(change.enabled === undefined ? {} : { enabled: change.enabled }),
        ...(change.inputs === undefined ? {} : { inputs: change.inputs }),
        ...(change.destination === undefined
          ? {}
          : { destination: change.destination }),
        revision: row.revision + 1,
        updatedAt: tick(),
      };
      rows.set(scheduleId, next);
      dropUnpinned();
      return next;
    },
    async delete(_tx, userId, scheduleId, expectedRevision) {
      const row = rows.get(scheduleId);
      if (!row || row.userId !== userId) return null;
      if (expectedRevision !== undefined && row.revision !== expectedRevision)
        return 'conflict';
      rows.delete(scheduleId);
      dropUnpinned();
      return row;
    },
  };
}

/** A key store that answers a recorded result for a reused key. */
function memoryIdempotency(): PipelineScheduleIdempotency<null> {
  const results = new Map<string, { params: string; result: unknown }>();
  return async (session, operation, key, params, run) => {
    const id = `${session.principalId}:${operation.name}:${key}`;
    const recorded = results.get(id);
    if (recorded) {
      if (recorded.params !== JSON.stringify(params))
        throw new Error('key reused');
      return PipelineScheduleResultSchema.parse(recorded.result);
    }
    const result = await run(null);
    results.set(id, { params: JSON.stringify(params), result });
    return result;
  };
}

function definitionRow(
  owner: ResourceOwner,
  readable = true,
): CloudRunDefinitionRow {
  return {
    rawPipeline: DOCUMENT,
    name: 'Hello',
    description: '',
    icon: '',
    owner,
    readable,
    packageDigest: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
}

function harness(
  options: { enabled?: boolean; shared?: CloudRunDefinitionRow | null } = {},
) {
  const store = memoryStore();
  const service = createPipelineScheduleService({
    store,
    definitions: createCloudRunDefinitionGet({
      async shared() {
        return options.shared === undefined
          ? definitionRow({ type: 'organization', id: ORG_A, name: 'A' })
          : options.shared;
      },
      async curated() {
        return definitionRow({ type: 'system' });
      },
    }),
    enabled: async () => options.enabled ?? true,
    idempotent: memoryIdempotency(),
  });
  return { store, service };
}

/** User 1, a member of organization A only. */
const session = {
  ...webCoreTestSession(1),
  user: {
    ...webCoreTestSession(1).user,
    organizationExternalIds: [ORG_A],
  },
};
const otherSession = webCoreTestSession(2);

const SNAPSHOT: PipelineScheduleWorkflowInput = {
  kind: 'snapshot',
  document: DOCUMENT,
  contentHash: sha256(DOCUMENT),
  packageDigest: DIGEST,
};

function create(
  overrides: Partial<PipelineScheduleCreateParams> = {},
): PipelineScheduleCreateParams {
  return {
    owner: 'personal',
    name: 'Morning digest',
    sourcePipelineId: 'pipeline-1',
    sourceRecordId: `record-${randomUUID()}`,
    workflow: SNAPSHOT,
    trigger: {
      kind: 'cron',
      expression: '0 9 * * 1-5',
      timeZone: 'Europe/Paris',
    },
    enabled: true,
    inputs: { project_id: 'p-1' },
    destination: { kind: 'global' },
    _meta: { idempotencyKey: randomUUID() },
    ...overrides,
  };
}

describe('cloud workflow schedules on the web core (CAN-6183)', () => {
  it('serves nothing while the cloud pipelines flag is off', async () => {
    const { service, store } = harness({ enabled: false });
    const answers = await Promise.all([
      outcome(service.create(session, create())),
      outcome(service.list(session, {})),
      outcome(service.get(session, { scheduleId: randomUUID() })),
      outcome(
        service.delete(session, {
          scheduleId: randomUUID(),
          _meta: { idempotencyKey: randomUUID() },
        }),
      ),
    ]);
    for (const answer of answers)
      expect(answer).toMatchObject({
        ok: false,
        error: { kind: 'capability_unavailable' },
      });
    expect(store.rows.size).toBe(0);
  });

  it('stores several schedules per workflow, one per desktop record', async () => {
    const { service, store } = harness();
    const first = await service.create(session, create());
    const second = await service.create(
      session,
      create({
        trigger: {
          kind: 'one_time',
          runAt: '2026-12-01T08:00:00.000Z',
          timeZone: 'America/New_York',
        },
      }),
    );
    expect(first.schedule).toMatchObject({
      revision: 1,
      sourcePipelineId: 'pipeline-1',
      workflow: {
        kind: 'snapshot',
        contentHash: sha256(DOCUMENT),
        packageDigest: DIGEST,
      },
    });
    // Two schedules share one snapshot, and reads never carry its document.
    expect(store.snapshots.size).toBe(1);
    const listed = await service.list(session, {
      sourcePipelineId: 'pipeline-1',
    });
    expect(listed.schedules.map((schedule) => schedule.scheduleId)).toEqual([
      first.schedule.scheduleId,
      second.schedule.scheduleId,
    ]);
    expect(JSON.stringify(listed)).not.toContain('echo hello');

    // A second schedule for the same record names the one it already has.
    const again = await outcome(
      service.create(
        session,
        create({ sourceRecordId: first.schedule.sourceRecordId }),
      ),
    );
    expect(again).toMatchObject({
      ok: false,
      error: {
        kind: 'already_exists',
        code: 'core.pipeline.schedule.sourceRecordTaken',
        details: { scheduleId: first.schedule.scheduleId },
      },
    });

    // A resend with the same key answers the recorded schedule.
    const params = create();
    const once = await service.create(session, params);
    const replay = await service.create(session, params);
    expect(replay.schedule.scheduleId).toBe(once.schedule.scheduleId);
    expect(store.rows.size).toBe(3);
  });

  it('pages the list with an opaque cursor', async () => {
    const { service } = harness();
    for (let index = 0; index < 3; index++)
      await service.create(session, create());
    const page = await service.list(session, { limit: 2 });
    expect(page.schedules).toHaveLength(2);
    expect(page.nextCursor).not.toBeNull();
    const rest = await service.list(session, {
      limit: 2,
      cursor: page.nextCursor ?? undefined,
    });
    expect(rest.schedules).toHaveLength(1);
    expect(rest.nextCursor).toBeNull();
  });

  it('runs only for owners the caller belongs to', async () => {
    const { service } = harness();
    await expect(
      service.create(session, create({ owner: `org:${ORG_A}` })),
    ).resolves.toBeDefined();
    expect(
      await outcome(service.create(session, create({ owner: `org:${ORG_B}` }))),
    ).toMatchObject({
      ok: false,
      error: {
        kind: 'permission_denied',
        code: 'core.pipeline.schedule.ownerDenied',
      },
    });
  });

  it('pins a definition readable for the owner, and refuses one that is not', async () => {
    const shared: PipelineScheduleWorkflowInput = {
      kind: 'definition',
      source: 'shared',
      definitionId: `shared:canopy-cloud:${SHARED_ID}`,
    };
    const readable = harness();
    const pinned = await readable.service.create(
      session,
      create({ owner: `org:${ORG_A}`, workflow: shared }),
    );
    expect(pinned.schedule.workflow).toEqual(shared);
    expect(
      (
        await readable.service.create(
          session,
          create({
            workflow: {
              kind: 'definition',
              source: 'curated',
              definitionId: 'curated:hello',
            },
          }),
        )
      ).schedule.workflow,
    ).toMatchObject({ source: 'curated' });

    // Organization A's workflow can't run for Personal.
    expect(
      await outcome(
        readable.service.create(
          session,
          create({ owner: 'personal', workflow: shared }),
        ),
      ),
    ).toMatchObject({
      ok: false,
      error: {
        kind: 'failed_precondition',
        code: 'core.pipeline.schedule.workflowUnavailable',
      },
    });
    const hidden = harness({
      shared: definitionRow({ type: 'user', id: 'u-9', name: 'Nine' }, false),
    });
    expect(
      await outcome(
        hidden.service.create(session, create({ workflow: shared })),
      ),
    ).toMatchObject({
      ok: false,
      error: { code: 'core.pipeline.schedule.workflowUnavailable' },
    });
    expect(hidden.store.rows.size).toBe(0);

    // Moving the schedule to an owner that can't run its workflow is refused.
    expect(
      await outcome(
        readable.service.update(session, {
          scheduleId: pinned.schedule.scheduleId,
          expectedRevision: 1,
          owner: 'personal',
          _meta: { idempotencyKey: randomUUID() },
        }),
      ),
    ).toMatchObject({
      ok: false,
      error: { code: 'core.pipeline.schedule.workflowUnavailable' },
    });
  });

  it('refuses a snapshot whose hash does not match its document', async () => {
    const { service, store } = harness();
    expect(
      await outcome(
        service.create(
          session,
          create({
            workflow: { ...SNAPSHOT, contentHash: sha256('something else') },
          }),
        ),
      ),
    ).toMatchObject({
      ok: false,
      error: {
        kind: 'invalid_argument',
        code: 'core.pipeline.schedule.digestMismatch',
      },
    });
    expect(store.rows.size).toBe(0);
  });

  it('refuses a converted Orchestrator workflow, which never runs in the cloud', async () => {
    const { service, store } = harness();
    const orchestrator = `name: Advisor check-in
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
    expect(
      await outcome(
        service.create(
          session,
          create({
            workflow: {
              kind: 'snapshot',
              document: orchestrator,
              contentHash: sha256(orchestrator),
              packageDigest: null,
            },
          }),
        ),
      ),
    ).toMatchObject({
      ok: false,
      error: {
        kind: 'failed_precondition',
        code: 'core.pipeline.schedule.workflowUnavailable',
        details: { reason: 'orchestrator' },
      },
    });
    expect(store.rows.size).toBe(0);
  });

  it('updates at the revision read, and re-pins a saved workflow', async () => {
    const { service, store } = harness();
    const { schedule } = await service.create(session, create());
    const stale = await outcome(
      service.update(session, {
        scheduleId: schedule.scheduleId,
        expectedRevision: 2,
        enabled: false,
        _meta: { idempotencyKey: randomUUID() },
      }),
    );
    expect(stale).toMatchObject({
      ok: false,
      error: {
        kind: 'conflict',
        code: 'core.pipeline.schedule.revisionConflict',
      },
    });
    const saved = `${DOCUMENT}      - run: echo again\n`;
    const updated = await service.update(session, {
      scheduleId: schedule.scheduleId,
      expectedRevision: 1,
      enabled: false,
      runCondition: 'test -f ready',
      workflow: {
        kind: 'snapshot',
        document: saved,
        contentHash: sha256(saved),
        packageDigest: null,
      },
      _meta: { idempotencyKey: randomUUID() },
    });
    expect(updated.schedule).toMatchObject({
      revision: 2,
      enabled: false,
      runCondition: 'test -f ready',
      workflow: { contentHash: sha256(saved), packageDigest: null },
    });
    // The old snapshot went with the last schedule that pinned it.
    expect([...store.snapshots.values()]).toEqual([saved]);
  });

  it('deletes a schedule and answers it as it was, only for its owner', async () => {
    const { service, store } = harness();
    const { schedule } = await service.create(session, create());
    await service.update(session, {
      scheduleId: schedule.scheduleId,
      expectedRevision: 1,
      trigger: { kind: 'cron', expression: '30 7 * * *', timeZone: 'UTC' },
      _meta: { idempotencyKey: randomUUID() },
    });

    // Another person can neither see nor delete it.
    expect(
      await outcome(
        service.get(otherSession, { scheduleId: schedule.scheduleId }),
      ),
    ).toMatchObject({
      ok: false,
      error: { kind: 'not_found', code: 'core.pipeline.schedule.notFound' },
    });
    expect(
      await outcome(
        service.delete(otherSession, {
          scheduleId: schedule.scheduleId,
          _meta: { idempotencyKey: randomUUID() },
        }),
      ),
    ).toMatchObject({ ok: false, error: { kind: 'not_found' } });

    const key = randomUUID();
    const deleted = await service.delete(session, {
      scheduleId: schedule.scheduleId,
      _meta: { idempotencyKey: key },
    });
    // The answer carries the edit made since the desktop last read it.
    expect(deleted.schedule).toMatchObject({
      revision: 2,
      trigger: { expression: '30 7 * * *', timeZone: 'UTC' },
    });
    expect(store.rows.size).toBe(0);
    expect(store.snapshots.size).toBe(0);
    // A retry answers the same deleted schedule; nothing is left to fire.
    const retried = await service.delete(session, {
      scheduleId: schedule.scheduleId,
      _meta: { idempotencyKey: key },
    });
    expect(retried.schedule.scheduleId).toBe(schedule.scheduleId);
    expect(
      await outcome(service.get(session, { scheduleId: schedule.scheduleId })),
    ).toMatchObject({ ok: false, error: { kind: 'not_found' } });
  });

  it('keeps the slot a desktop fired before the move, answered only at revision 2 (CAN-6917)', async () => {
    const { service, store } = harness();
    const firedThrough = '2026-11-16T08:00:00.000Z';
    const created = await service.create(
      session,
      create({ firedThrough, revision: 2 }),
    );
    expect(created.schedule.firedThrough).toBe(firedThrough);
    // The id each scheduled run reads, which the model preflight takes: a
    // snapshot's names its desktop pipeline and content hash.
    expect(created.schedule.runDefinitionId).toMatch(
      new RegExp(`^workflow-snapshot:[0-9a-f]{64}:${sha256(DOCUMENT)}$`),
    );
    const row = store.rows.get(created.schedule.scheduleId);
    expect(row?.firedThrough?.toISOString()).toBe(firedThrough);
    // A caller that doesn't send the revision gets the previous output.
    const plain = await service.get(session, {
      scheduleId: created.schedule.scheduleId,
    });
    expect(Object.hasOwn(plain.schedule, 'firedThrough')).toBe(false);
    expect(Object.hasOwn(plain.schedule, 'runDefinitionId')).toBe(false);
    expect(PipelineScheduleResultSchema.safeParse(plain).success).toBe(true);
    // A schedule no desktop fired answers null.
    const fresh = await service.create(session, create({ revision: 2 }));
    expect(fresh.schedule.firedThrough).toBeNull();

    // The scheduler fires a later slot; the delete a desktop moves back
    // with answers it, so the desktop fires only after it.
    if (row !== undefined)
      store.rows.set(row.scheduleId, {
        ...row,
        firedThrough: new Date('2026-11-16T09:00:00.000Z'),
      });
    const key = randomUUID();
    const deleted = await service.delete(session, {
      scheduleId: created.schedule.scheduleId,
      revision: 2,
      _meta: { idempotencyKey: key },
    });
    expect(deleted.schedule.firedThrough).toBe('2026-11-16T09:00:00.000Z');
    // A retry after a lost answer replays it.
    const retried = await service.delete(session, {
      scheduleId: created.schedule.scheduleId,
      revision: 2,
      _meta: { idempotencyKey: key },
    });
    expect(retried.schedule.firedThrough).toBe('2026-11-16T09:00:00.000Z');
  });
});
