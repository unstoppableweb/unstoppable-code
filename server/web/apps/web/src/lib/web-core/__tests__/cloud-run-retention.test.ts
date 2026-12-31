const mockObjects = new Set<string>();
const mockStuck = new Set<string>();
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/uploads/private-object-storage', () => ({
  listPrivateObjects: async (prefix: string) =>
    [...mockObjects]
      .filter((name) => name.startsWith(prefix))
      .map((name) => ({ name })),
  deletePrivateObject: async (name: string) => {
    if (mockStuck.has(name)) throw new Error('Storage is down.');
    mockObjects.delete(name);
  },
}));

import {
  createCloudRunRetentionSweeper,
  type CloudRunCleanupFacts,
  type CloudRunRetentionStore,
} from '../cloud-run-retention';
import { CLOUD_RUN_SUPERVISION_PHASES } from '../cloud-run-supervision';
import { WEB_CORE_RUN_RECORD_RETENTION_MS } from '../run-records';
import { runCloudRunRetentionLoop } from '../../../worker/cloud-run-supervisor-worker';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const NOW = new Date('2026-11-14T12:00:00.000Z');
const at = (ms: number) => new Date(NOW.getTime() + ms);

type Lease = CloudRunCleanupFacts['leases'][number];
const HELD: Lease = {
  key: 1,
  leaseEpoch: 1,
  releasedAt: null,
  expiresAt: at(4 * MINUTE),
  openCredentials: 1,
};
const LAPSED = { ...HELD, expiresAt: at(-DAY) };
const RELEASED = { ...LAPSED, releasedAt: at(-DAY), openCredentials: 0 };
const idle = (phase: 'ended' | 'paused', staged = false) => ({
  phase,
  incarnationId: null,
  claimedUntil: null,
  staged,
});

const runs = new Map<string, CloudRunCleanupFacts>();
let clock = NOW;
let beforeSettle: (settle: number) => void = () => undefined;
let settles = 0;
const looks: unknown[] = [];
const logged: unknown[] = [];

const store: CloudRunRetentionStore = {
  candidates: async ({ exclude, limit, ...look }) => {
    looks.push({ ...look, limit });
    return [...runs.keys()]
      .filter((id) => !exclude.includes(id))
      .slice(0, limit);
  },
  settle: async (id, _now, apply) => {
    settles += 1;
    beforeSettle(settles);
    const facts = runs.get(id);
    if (facts === undefined) return null;
    const change = (patch: Partial<CloudRunCleanupFacts>) => {
      runs.set(id, { ...(runs.get(id) ?? facts), ...patch });
    };
    const leases = (keys: readonly number[], patch: Partial<Lease>) =>
      change({
        leases: (runs.get(id) ?? facts).leases.map((lease) =>
          keys.includes(lease.key) ? { ...lease, ...patch } : lease,
        ),
      });
    return apply(facts, {
      releaseLeases: async (keys, releasedAt) =>
        leases(keys, { releasedAt, openCredentials: 0 }),
      revokeCredentials: async (keys) => leases(keys, { openCredentials: 0 }),
      clearStaging: async () =>
        change({
          supervision: facts.supervision && {
            ...facts.supervision,
            staged: false,
          },
        }),
      deleteCheckpoints: async (keys) =>
        change({
          checkpoints: facts.checkpoints.filter(
            ({ key }) => !keys.includes(key),
          ),
        }),
      deleteRun: async () => void runs.delete(id),
    });
  },
};

const objectsOf = (id: string) =>
  ['checkpoint', 'transcript', 'unrecorded'].map(
    (kind) => `web-core-runs/${id}/1/${kind}`,
  );

function add(id: string, patch: Partial<CloudRunCleanupFacts> = {}) {
  for (const object of objectsOf(id)) mockObjects.add(object);
  const facts: CloudRunCleanupFacts = {
    operationId: id,
    terminal: true,
    retainUntil: NOW,
    supervision: idle('ended'),
    delegationIds: [id],
    leases: [RELEASED],
    checkpoints: [{ key: 7, objectKey: `web-core-runs/${id}/1/checkpoint` }],
    strayObjectKeys: [],
    ...patch,
  };
  runs.set(id, facts);
  return facts;
}

const sweeper = (limit?: number) =>
  createCloudRunRetentionSweeper({
    store,
    now: () => clock,
    limit,
    log: (event, data) => logged.push([event, data]),
  });
const NOTHING = {
  runsPurged: 0,
  checkpointsDeleted: 0,
  leasesReleased: 0,
  credentialsRevoked: 0,
  stagingCleared: 0,
  objectsDeleted: 0,
  failures: 0,
};
async function expectSweep(
  did: Partial<typeof NOTHING>,
  sweep = sweeper().sweep,
) {
  expect(await sweep()).toEqual({ ...NOTHING, ...did });
}

beforeEach(() => {
  for (const held of [mockObjects, mockStuck, runs]) held.clear();
  looks.length = 0;
  logged.length = 0;
  settles = 0;
  clock = NOW;
  beforeSettle = () => undefined;
});

describe('cloud run retention (CAN-6870)', () => {
  test('never touches a run that holds or may take a sandbox', async () => {
    const claims = [at(MINUTE / 2), at(-MINUTE), null];
    const holding = [
      ...CLOUD_RUN_SUPERVISION_PHASES.filter(
        (phase) => phase !== 'ended' && phase !== 'paused',
      ).flatMap((phase) =>
        claims.map((claimedUntil) => ({
          phase,
          incarnationId: phase === 'pending' ? null : 'sandbox',
          claimedUntil,
          staged: true,
        })),
      ),
      { ...idle('paused', true), claimedUntil: at(1) },
      { ...idle('ended', true), claimedUntil: at(1) },
      { ...idle('paused', true), incarnationId: 'sandbox' },
    ];
    for (const supervision of holding)
      for (const lease of [HELD, LAPSED, RELEASED])
        for (const terminal of [true, false])
          add(`run-${String(runs.size)}`, {
            supervision,
            terminal,
            leases: [lease],
          });
    add('never supervised', {
      supervision: null,
      terminal: false,
      leases: [LAPSED],
    });
    const before = [new Map(runs), new Set(mockObjects)];

    await expectSweep({}, sweeper(runs.size).sweep);

    expect([runs, mockObjects]).toEqual(before);
  });

  test("revokes a credential left open on a live run's released epoch, never the current one's", async () => {
    const live = add('live', {
      terminal: false,
      supervision: {
        phase: 'running',
        incarnationId: 'sandbox',
        claimedUntil: null,
        staged: true,
      },
      leases: [
        { ...RELEASED, openCredentials: 1 },
        { ...HELD, key: 2 },
      ],
    });
    await expectSweep({ credentialsRevoked: 1 });
    expect(runs.get('live')).toEqual({
      ...live,
      leases: [RELEASED, { ...HELD, key: 2 }],
    });
  });

  test("ends an ended run's orphaned epoch after 10 minutes, then deletes its checkpoints and keeps the rest 90 days", async () => {
    expect(WEB_CORE_RUN_RECORD_RETENTION_MS).toBe(90 * DAY);
    const [checkpoint = '', ...kept] = objectsOf('ended');
    const ended = add('ended', {
      retainUntil: at(90 * DAY),
      supervision: { ...idle('ended', true), claimedUntil: NOW },
      leases: [{ ...HELD, expiresAt: NOW }],
    });
    clock = at(10 * MINUTE - 1);
    await expectSweep({ stagingCleared: 1 });
    expect(runs.get('ended')).toEqual({
      ...ended,
      supervision: { ...ended.supervision, staged: false },
    });

    clock = at(10 * MINUTE);
    mockStuck.add(checkpoint);
    await expectSweep({ leasesReleased: 1, failures: 1 });
    expect(runs.get('ended')?.checkpoints).toHaveLength(1);

    mockStuck.clear();
    await expectSweep({ checkpointsDeleted: 1, objectsDeleted: 1 });
    expect(runs.get('ended')).toMatchObject({
      leases: [{ releasedAt: clock, openCredentials: 0 }],
      checkpoints: [],
    });
    expect([...mockObjects]).toEqual(kept);

    clock = at(90 * DAY - 1);
    await expectSweep({});
    add('no date', { retainUntil: null, checkpoints: [] });
    clock = at(90 * DAY);
    await expectSweep({ runsPurged: 1, objectsDeleted: 2 });
    expect([...runs.keys()]).toEqual(['no date']);
  });

  test("ends a paused run's orphaned epoch but keeps its checkpoints for the resume", async () => {
    const paused = add('paused', {
      terminal: false,
      retainUntil: null,
      supervision: idle('paused', true),
      leases: [{ ...LAPSED, expiresAt: null }],
    });
    await expectSweep({ leasesReleased: 1, stagingCleared: 1 });
    expect(runs.get('paused')?.checkpoints).toEqual(paused.checkpoints);
    expect([...mockObjects]).toEqual(objectsOf('paused'));
  });

  test("deletes a due run with every object under its delegations and nothing of another run or a pipeline's data", async () => {
    const pipelineData = 'web-core-pipeline-data/principal/user:p/def-1/data';
    for (const object of ['stray', pipelineData, ...objectsOf('child')])
      mockObjects.add(object);
    add('due', { childDelegationIds: ['child'], strayObjectKeys: ['stray'] });
    add('unsupervised', { supervision: null, delegationIds: [] });
    mockObjects.delete('web-core-runs/due/1/checkpoint');
    const other = add('due-2', { retainUntil: at(1), checkpoints: [] });

    await expectSweep({
      runsPurged: 2,
      checkpointsDeleted: 2,
      objectsDeleted: 6,
    });

    expect([...runs.values()]).toEqual([other]);
    expect([...mockObjects]).toEqual([
      pipelineData,
      ...objectsOf('unsupervised'),
      ...objectsOf('due-2'),
    ]);
    expect(looks).toEqual([
      { now: NOW, orphanLeaseGraceMs: 10 * MINUTE, limit: 50 },
    ]);
  });

  test.each<[string, Partial<CloudRunCleanupFacts>]>([
    [
      'was taken up again',
      { supervision: { ...idle('ended'), phase: 'running' } },
    ],
    ['gained an object', { strayObjectKeys: ['late'], checkpoints: [] }],
    ['is to be kept longer', { retainUntil: at(DAY), checkpoints: [] }],
  ])(
    'keeps the records of a due run that %s while its objects went',
    async (_, change) => {
      const due = add('due');
      beforeSettle = (settle) => {
        if (settle === 2) runs.set('due', { ...due, ...change });
      };
      await expectSweep({ objectsDeleted: 3 });
      expect(runs.get('due')).toEqual({ ...due, ...change });
    },
  );

  test('keeps the records of a run it could not finish, tries it again an hour later, and lets the runs behind it through', async () => {
    const [, stuck = ''] = objectsOf('stuck');
    mockStuck.add(stuck);
    for (const id of ['stuck', 'broken', 'behind']) add(id);
    beforeSettle = (settle) => {
      if (settle === 3) throw new Error('Database is down.');
    };
    const { sweep } = sweeper(2);

    await expectSweep(
      { failures: 2, objectsDeleted: 2, checkpointsDeleted: 1 },
      sweep,
    );
    expect([...runs.keys()]).toEqual(['stuck', 'broken', 'behind']);
    expect(mockObjects.has(stuck)).toBe(true);
    expect(logged).toEqual([
      [
        'cloud_run_retention.run_failed',
        expect.objectContaining({
          operationId: 'stuck',
          cause: expect.anything(),
        }),
      ],
      [
        'cloud_run_retention.run_failed',
        { operationId: 'broken', error: new Error('Database is down.') },
      ],
    ]);

    mockStuck.clear();
    clock = at(60 * MINUTE - 1);
    await sweep();
    expect([...runs.keys()]).toEqual(['stuck', 'broken']);
    clock = at(60 * MINUTE);
    await sweep();
    expect(runs.size + mockObjects.size).toBe(0);
  });

  test('the worker sweeps on its interval until shutdown and survives a failed sweep', async () => {
    const controller = new AbortController();
    const sweep = jest
      .fn()
      .mockRejectedValueOnce(new Error('Database is down.'))
      .mockResolvedValue({ runsPurged: 1 });
    const sleeps: number[] = [];
    const error = jest.fn();
    await runCloudRunRetentionLoop({
      signal: controller.signal,
      intervalMs: 300_000,
      logger: {
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error,
        child: jest.fn(),
      },
      sweep,
      sleep: async (ms) => {
        if (sleeps.push(ms) === 3) controller.abort();
      },
    });
    expect(sweep).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([300_000, 300_000, 300_000]);
    expect(error).toHaveBeenCalledTimes(1);
  });
});
