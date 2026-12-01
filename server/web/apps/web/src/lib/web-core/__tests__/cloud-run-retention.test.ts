// CAN-6870 (cloud pipelines CP-53): what a cloud run leaves behind is kept
// for its retention and then deleted, and orphans of crashed or abandoned
// runs are swept, but never anything a live run still uses. A run's records,
// logs and artifacts are kept 90 days after it ends, then deleted with every
// object under its delegations; its checkpoints go once it ended and its
// epochs are released; a lease epoch nothing will end, a runner credential
// open on a released epoch and staging left on a supervision that holds no
// incarnation are released, revoked and cleared. A run whose supervision
// holds or may take an incarnation keeps everything, whatever its leases'
// expiry says.

// The run records are reached only through the store port below.
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/uploads/private-object-storage', () => ({
  listPrivateObjects: () => Promise.reject(new Error('Use the test store.')),
  deletePrivateObject: () => Promise.reject(new Error('Use the test store.')),
}));

import {
  CLOUD_RUN_ORPHAN_LEASE_GRACE_MS,
  CLOUD_RUN_RETENTION_FAILURE_BACKOFF_MS,
  cloudRunObjectPrefix,
  createCloudRunRetentionSweeper,
  planCloudRunCleanup,
  sweepCloudRunData,
  type CloudRunCleanupFacts,
  type CloudRunCleanupWrites,
  type CloudRunRetentionObjects,
  type CloudRunRetentionStore,
} from '../cloud-run-retention';
import {
  CLOUD_RUN_SUPERVISION_PHASES,
  type CloudRunSupervisionPhase,
} from '../cloud-run-supervision';
import { WEB_CORE_RUN_RECORD_RETENTION_MS } from '../run-records';
import { runCloudRunRetentionLoop } from '../../../worker/cloud-run-supervisor-worker';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-11-14T12:00:00.000Z');
const RUN = '0b6c5b0e-6a5f-4c39-9a1e-3f4f7a1d2c11';
const OTHER = '7d2a1c44-3b8e-4f10-9c55-1a2b3c4d5e6f';
const DELEGATION = 'a3c1f0d2-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const OTHER_DELEGATION = 'b4d2e1f3-6a7b-4c8d-9e0f-1a2b3c4d5e6f';
const CHILD_DELEGATION = 'c5e3f2a4-7b8c-4d9e-8f1a-2b3c4d5e6f70';

function ago(ms: number): Date {
  return new Date(NOW.getTime() - ms);
}

function later(ms: number): Date {
  return new Date(NOW.getTime() + ms);
}

interface MemoryCredential {
  revokedAt: Date | null;
  revokeReason: string | null;
}

interface MemoryLease {
  readonly key: number;
  readonly leaseEpoch: number;
  releasedAt: Date | null;
  releaseReason: string | null;
  expiresAt: Date | null;
  credentials: MemoryCredential[];
}

interface MemorySupervision {
  phase: CloudRunSupervisionPhase;
  incarnationId: string | null;
  lockedUntil: Date | null;
  staging: string | null;
}

interface MemoryRun {
  readonly operationId: string;
  status:
    | 'queued'
    | 'running'
    | 'paused'
    | 'completed'
    | 'failed'
    | 'cancelled';
  retainUntil: Date | null;
  supervision: MemorySupervision | null;
  readonly delegationId: string;
  /** Its child runs' delegations (CAN-6868). */
  readonly childDelegationIds?: readonly string[];
  leases: MemoryLease[];
  checkpoints: { key: number; objectKey: string }[];
  artifacts: { objectKey: string }[];
}

/**
 * The store with the database's shape: what `settle` reads is the run as it
 * is, and the writes change it in place. The Prisma store reads the same
 * facts under the run's writers' locks (`cloud-run-retention-store.ts`).
 */
class MemoryRetentionStore implements CloudRunRetentionStore {
  readonly runs = new Map<string, MemoryRun>();
  settles = 0;

  add(run: MemoryRun): MemoryRun {
    this.runs.set(run.operationId, run);
    return run;
  }

  /** Oldest due first, as the Prisma store orders them, within the limit. */
  async candidates(input: {
    readonly limit: number;
    readonly exclude: readonly string[];
  }): Promise<readonly string[]> {
    return [...this.runs.values()]
      .filter((run) => !input.exclude.includes(run.operationId))
      .sort(
        (a, b) =>
          (a.retainUntil?.getTime() ?? Infinity) -
          (b.retainUntil?.getTime() ?? Infinity),
      )
      .slice(0, input.limit)
      .map((run) => run.operationId);
  }

  async settle<T>(
    operationId: string,
    _now: Date,
    apply: (
      facts: CloudRunCleanupFacts,
      writes: CloudRunCleanupWrites,
    ) => Promise<T>,
  ): Promise<T | null> {
    this.settles += 1;
    const run = this.runs.get(operationId);
    if (run === undefined) return null;
    const prefix = cloudRunObjectPrefix(run.delegationId);
    const facts: CloudRunCleanupFacts = {
      operationId,
      terminal: ['completed', 'failed', 'cancelled'].includes(run.status),
      retainUntil: run.retainUntil,
      supervision:
        run.supervision === null
          ? null
          : {
              phase: run.supervision.phase,
              incarnationId: run.supervision.incarnationId,
              claimedUntil: run.supervision.lockedUntil,
              staged: run.supervision.staging !== null,
            },
      delegationIds: [run.delegationId],
      childDelegationIds: run.childDelegationIds ?? [],
      leases: run.leases.map((lease) => ({
        key: lease.key,
        leaseEpoch: lease.leaseEpoch,
        releasedAt: lease.releasedAt,
        expiresAt: lease.expiresAt,
        openCredentials: lease.credentials.filter((c) => c.revokedAt === null)
          .length,
      })),
      checkpoints: run.checkpoints.map((checkpoint) => ({ ...checkpoint })),
      strayObjectKeys: [...run.checkpoints, ...run.artifacts]
        .map((object) => object.objectKey)
        .filter((key) => !key.startsWith(prefix)),
    };
    const writes: CloudRunCleanupWrites = {
      releaseLeases: async (keys, at) => {
        for (const lease of run.leases.filter((l) => keys.includes(l.key))) {
          if (lease.releasedAt !== null) continue;
          lease.releasedAt = at;
          lease.releaseReason = 'EXPIRED';
          for (const credential of lease.credentials)
            if (credential.revokedAt === null) {
              credential.revokedAt = at;
              credential.revokeReason = 'EXPIRED';
            }
        }
      },
      revokeCredentials: async (keys, at) => {
        for (const lease of run.leases.filter((l) => keys.includes(l.key))) {
          if (lease.releasedAt === null) continue;
          for (const credential of lease.credentials)
            if (credential.revokedAt === null) {
              credential.revokedAt = at;
              credential.revokeReason = lease.releaseReason;
            }
        }
      },
      clearStaging: async () => {
        if (run.supervision !== null) run.supervision.staging = null;
      },
      deleteCheckpoints: async (keys) => {
        run.checkpoints = run.checkpoints.filter((c) => !keys.includes(c.key));
      },
      deleteRun: async () => {
        this.runs.delete(operationId);
      },
    };
    return apply(facts, writes);
  }
}

class MemoryObjects implements CloudRunRetentionObjects {
  readonly objects = new Set<string>();
  /** Keys whose delete fails, until removed. */
  readonly failing = new Set<string>();
  readonly deleted: string[] = [];

  async list(prefix: string): Promise<readonly string[]> {
    return [...this.objects].filter((key) => key.startsWith(prefix));
  }

  async delete(objectKey: string): Promise<void> {
    if (this.failing.has(objectKey)) throw new Error('Storage is down.');
    this.objects.delete(objectKey);
    this.deleted.push(objectKey);
  }
}

let nextKey = 1;

function key(delegationId: string, epoch: number, kind: string): string {
  nextKey += 1;
  return `${cloudRunObjectPrefix(delegationId)}${String(epoch)}/${kind}/obj-${String(nextKey)}`;
}

function lease(
  leaseEpoch: number,
  patch: Partial<MemoryLease> = {},
): MemoryLease {
  nextKey += 1;
  return {
    key: nextKey,
    leaseEpoch,
    releasedAt: null,
    releaseReason: null,
    expiresAt: later(4 * 60_000),
    credentials: [{ revokedAt: null, revokeReason: null }],
    ...patch,
  };
}

/** A run with a checkpoint, a step log and a transcript in storage. */
function run(
  objects: MemoryObjects,
  patch: Partial<MemoryRun> & { operationId?: string; delegationId?: string },
): MemoryRun {
  const delegationId = patch.delegationId ?? DELEGATION;
  const checkpoint = key(delegationId, 1, 'checkpoint');
  const log = key(delegationId, 1, 'step_log');
  const transcript = key(delegationId, 1, 'transcript');
  for (const object of [checkpoint, log, transcript])
    objects.objects.add(object);
  nextKey += 1;
  return {
    operationId: RUN,
    status: 'running',
    retainUntil: null,
    supervision: {
      phase: 'running',
      incarnationId: `${RUN}.1`,
      lockedUntil: later(30_000),
      staging: 'envelope',
    },
    delegationId,
    leases: [lease(1)],
    checkpoints: [{ key: nextKey, objectKey: checkpoint }],
    artifacts: [{ objectKey: log }, { objectKey: transcript }],
    ...patch,
  };
}

function snapshot(store: MemoryRetentionStore, objects: MemoryObjects) {
  return JSON.stringify({
    runs: [...store.runs.values()],
    objects: [...objects.objects].sort(),
  });
}

function sweep(store: MemoryRetentionStore, objects: MemoryObjects, at = NOW) {
  return sweepCloudRunData({ store, objects, now: () => at });
}

describe('cloud run retention (CAN-6870)', () => {
  test('keeps a run 90 days after it ends', () => {
    expect(WEB_CORE_RUN_RECORD_RETENTION_MS).toBe(90 * DAY_MS);
  });

  // Every phase in which the supervisor holds, or may take, an incarnation:
  // with or without a claim; a lease renewed a moment ago, long expired (a
  // worker died; the next one takes the run over), or already released (the
  // epoch ended, the sandbox delete still pending); and even a run whose
  // operation already ended while its release is still under way.
  const LIVE_PHASES = CLOUD_RUN_SUPERVISION_PHASES.filter(
    (phase) => phase !== 'ended' && phase !== 'paused',
  );
  const LEASES = ['renewed', 'expired', 'released'] as const;
  const LIVE_CASES = LIVE_PHASES.flatMap((phase) =>
    [true, false].flatMap((claimedNow) =>
      LEASES.flatMap((leaseState) =>
        (['running', 'completed'] as const).map((status) => ({
          phase,
          claimedNow,
          leaseState,
          status,
        })),
      ),
    ),
  );

  function liveLease(state: (typeof LEASES)[number]): MemoryLease {
    if (state === 'renewed') return lease(1);
    if (state === 'expired') return lease(1, { expiresAt: ago(DAY_MS) });
    return lease(1, {
      releasedAt: ago(60_000),
      releaseReason: 'PROCESS_ENDED',
      expiresAt: ago(60_000),
      credentials: [{ revokedAt: ago(60_000), revokeReason: 'PROCESS_ENDED' }],
    });
  }

  test.each(LIVE_CASES)(
    'never touches a live run: $phase, claimed $claimedNow, lease $leaseState, run $status',
    async ({ phase, claimedNow, leaseState, status }) => {
      const objects = new MemoryObjects();
      const store = new MemoryRetentionStore();
      store.add(
        run(objects, {
          status,
          // Even past its retention.
          retainUntil: status === 'completed' ? ago(DAY_MS) : null,
          supervision: {
            phase,
            incarnationId: phase === 'pending' ? null : `${RUN}.1`,
            lockedUntil: claimedNow ? later(30_000) : ago(60_000),
            staging: 'envelope',
          },
          leases: [liveLease(leaseState)],
        }),
      );
      const before = snapshot(store, objects);
      const result = await sweep(store, objects);
      expect(snapshot(store, objects)).toBe(before);
      expect(result).toMatchObject({
        runsPurged: 0,
        checkpointsDeleted: 0,
        leasesReleased: 0,
        credentialsRevoked: 0,
        stagingCleared: 0,
        objectsDeleted: 0,
      });
    },
  );

  test('never touches a paused run a worker claimed, nor one parked with an incarnation', async () => {
    const objects = new MemoryObjects();
    const store = new MemoryRetentionStore();
    // A resume is being taken up: the worker holds the claim.
    store.add(
      run(objects, {
        status: 'paused',
        supervision: {
          phase: 'paused',
          incarnationId: null,
          lockedUntil: later(30_000),
          staging: 'envelope',
        },
        leases: [lease(1, { expiresAt: ago(DAY_MS) })],
      }),
    );
    store.add(
      run(objects, {
        operationId: OTHER,
        delegationId: OTHER_DELEGATION,
        status: 'paused',
        supervision: {
          phase: 'paused',
          incarnationId: `${OTHER}.1`,
          lockedUntil: null,
          staging: 'envelope',
        },
        leases: [lease(1, { expiresAt: ago(DAY_MS) })],
      }),
    );
    const before = snapshot(store, objects);
    await sweep(store, objects);
    expect(snapshot(store, objects)).toBe(before);
  });

  test('revokes a credential left open on a live run’s superseded epoch, never the current one’s', async () => {
    const objects = new MemoryObjects();
    const store = new MemoryRetentionStore();
    const live = store.add(
      run(objects, {
        leases: [
          lease(1, {
            releasedAt: ago(DAY_MS),
            releaseReason: 'SUPERSEDED',
            expiresAt: ago(DAY_MS),
          }),
          lease(2),
        ],
      }),
    );
    const result = await sweep(store, objects);
    expect(result.credentialsRevoked).toBe(1);
    expect(live.leases[0]?.credentials[0]).toEqual({
      revokedAt: NOW,
      revokeReason: 'SUPERSEDED',
    });
    expect(live.leases[1]).toMatchObject({
      releasedAt: null,
      credentials: [{ revokedAt: null, revokeReason: null }],
    });
    expect(live.supervision?.staging).toBe('envelope');
    expect(live.checkpoints).toHaveLength(1);
  });

  test('releases an ended run’s orphaned epoch, revokes its credential, clears its staging and deletes its checkpoints', async () => {
    const objects = new MemoryObjects();
    const store = new MemoryRetentionStore();
    // The supervisor's end_incarnation gave up after ten attempts: the run
    // ended with its epoch unreleased, and no later grant will supersede it.
    const ended = store.add(
      run(objects, {
        status: 'completed',
        retainUntil: later(WEB_CORE_RUN_RECORD_RETENTION_MS),
        supervision: {
          phase: 'ended',
          incarnationId: null,
          lockedUntil: ago(60_000),
          staging: 'envelope',
        },
        leases: [lease(1, { expiresAt: later(60_000) })],
      }),
    );
    const checkpoint = ended.checkpoints[0]?.objectKey ?? '';

    // Still inside its TTL and the grace after it: the epoch stays, and
    // so do the checkpoints, since the run is not fenced yet.
    const early = await sweep(
      store,
      objects,
      later(60_000 + CLOUD_RUN_ORPHAN_LEASE_GRACE_MS - 1),
    );
    expect(early.leasesReleased).toBe(0);
    expect(ended.leases[0]?.releasedAt).toBeNull();
    expect(ended.checkpoints).toHaveLength(1);
    // The staging goes at once: nothing holds an incarnation.
    expect(ended.supervision?.staging).toBeNull();

    const at = later(60_000 + CLOUD_RUN_ORPHAN_LEASE_GRACE_MS);
    const result = await sweep(store, objects, at);
    expect(result).toMatchObject({
      leasesReleased: 1,
      checkpointsDeleted: 1,
      runsPurged: 0,
    });
    expect(ended.leases[0]).toMatchObject({
      releasedAt: at,
      releaseReason: 'EXPIRED',
      credentials: [{ revokedAt: at, revokeReason: 'EXPIRED' }],
    });
    expect(ended.checkpoints).toEqual([]);
    expect(objects.objects.has(checkpoint)).toBe(false);
    // Logs and transcripts stay for the run's retention.
    for (const artifact of ended.artifacts)
      expect(objects.objects.has(artifact.objectKey)).toBe(true);
    expect(store.runs.has(RUN)).toBe(true);
  });

  test('releases a parked paused run’s orphaned epoch and staging but keeps its checkpoints for the resume', async () => {
    const objects = new MemoryObjects();
    const store = new MemoryRetentionStore();
    const parked = store.add(
      run(objects, {
        status: 'paused',
        supervision: {
          phase: 'paused',
          incarnationId: null,
          lockedUntil: null,
          staging: 'envelope',
        },
        leases: [lease(1, { expiresAt: ago(DAY_MS) })],
      }),
    );
    const result = await sweep(store, objects);
    expect(result).toMatchObject({
      leasesReleased: 1,
      stagingCleared: 1,
      checkpointsDeleted: 0,
    });
    expect(parked.leases[0]?.releaseReason).toBe('EXPIRED');
    expect(parked.supervision?.staging).toBeNull();
    expect(parked.checkpoints).toHaveLength(1);
  });

  test('deletes a run and every object under its delegations once its retention passed, and nothing of another', async () => {
    const objects = new MemoryObjects();
    const store = new MemoryRetentionStore();
    const endedAt = ago(WEB_CORE_RUN_RECORD_RETENTION_MS);
    const due = store.add(
      run(objects, {
        status: 'failed',
        retainUntil: new Date(
          endedAt.getTime() + WEB_CORE_RUN_RECORD_RETENTION_MS,
        ),
        supervision: {
          phase: 'ended',
          incarnationId: null,
          lockedUntil: null,
          staging: null,
        },
        leases: [
          lease(1, { releasedAt: endedAt, releaseReason: 'PROCESS_ENDED' }),
        ],
        childDelegationIds: [CHILD_DELEGATION],
      }),
    );
    // An object whose record never committed (`cloud-run-storage.ts`).
    const unrecorded = key(DELEGATION, 1, 'report');
    objects.objects.add(unrecorded);
    // A child run's step transcript, under its own delegation (CAN-6868).
    const childTranscript = key(CHILD_DELEGATION, 1, 'transcript');
    objects.objects.add(childTranscript);
    // A run ended a day later, and a pipeline's data, which no run owns.
    const kept = store.add(
      run(objects, {
        operationId: OTHER,
        delegationId: OTHER_DELEGATION,
        status: 'completed',
        retainUntil: later(DAY_MS),
        supervision: {
          phase: 'ended',
          incarnationId: null,
          lockedUntil: null,
          staging: null,
        },
        leases: [
          lease(1, { releasedAt: ago(DAY_MS), releaseReason: 'PROCESS_ENDED' }),
        ],
        checkpoints: [],
      }),
    );
    const pipelineData = 'web-core-pipeline-data/principal/user:p/def-1/data';
    objects.objects.add(pipelineData);
    const owned = [
      ...due.checkpoints.map((c) => c.objectKey),
      ...due.artifacts.map((a) => a.objectKey),
      unrecorded,
      childTranscript,
    ];

    const result = await sweep(store, objects);
    expect(result).toMatchObject({ runsPurged: 1, failures: 0 });
    expect(store.runs.has(RUN)).toBe(false);
    for (const object of owned) expect(objects.objects.has(object)).toBe(false);
    expect(store.runs.get(OTHER)).toBe(kept);
    for (const artifact of kept.artifacts)
      expect(objects.objects.has(artifact.objectKey)).toBe(true);
    expect(objects.objects.has(pipelineData)).toBe(true);
  });

  test('keeps a due run’s records while an object fails to delete, and deletes them on a later sweep', async () => {
    const objects = new MemoryObjects();
    const store = new MemoryRetentionStore();
    const due = store.add(
      run(objects, {
        status: 'cancelled',
        retainUntil: ago(1),
        supervision: {
          phase: 'ended',
          incarnationId: null,
          lockedUntil: null,
          staging: null,
        },
        leases: [
          lease(1, {
            releasedAt: ago(DAY_MS),
            releaseReason: 'CHILD_TERMINAL',
          }),
        ],
      }),
    );
    const stuck = due.artifacts[0]?.objectKey ?? '';
    objects.failing.add(stuck);
    const first = await sweep(store, objects);
    expect(first).toMatchObject({ runsPurged: 0, failures: 1 });
    expect(store.runs.get(RUN)?.artifacts).toHaveLength(2);
    expect(objects.objects.has(stuck)).toBe(true);

    objects.failing.delete(stuck);
    const second = await sweep(store, objects);
    expect(second).toMatchObject({ runsPurged: 1, failures: 0 });
    expect(store.runs.has(RUN)).toBe(false);
    expect(objects.objects.has(stuck)).toBe(false);
  });

  test('never lets the oldest runs that keep failing hold back the runs behind them', async () => {
    const objects = new MemoryObjects();
    const store = new MemoryRetentionStore();
    const due = (operationId: string, delegationId: string, endedAgo: number) =>
      store.add(
        run(objects, {
          operationId,
          delegationId,
          status: 'completed',
          retainUntil: ago(endedAgo),
          supervision: {
            phase: 'ended',
            incarnationId: null,
            lockedUntil: null,
            staging: null,
          },
          leases: [
            lease(1, {
              releasedAt: ago(DAY_MS),
              releaseReason: 'PROCESS_ENDED',
            }),
          ],
        }),
      );
    // The two oldest due runs, whose objects storage keeps refusing to
    // delete, fill a sweep of two; a third, newer one waits behind them.
    const stuck = [
      due(RUN, DELEGATION, 3 * DAY_MS),
      due(OTHER, OTHER_DELEGATION, 2 * DAY_MS),
    ];
    for (const one of stuck)
      for (const artifact of one.artifacts)
        objects.failing.add(artifact.objectKey);
    const newer = '9f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f';
    due(newer, 'c5e3f2a4-7b8c-4d9e-8f0a-1b2c3d4e5f6a', DAY_MS);
    let clock = NOW;
    const sweeper = createCloudRunRetentionSweeper({
      store,
      objects,
      now: () => clock,
      limit: 2,
    });

    const first = await sweeper.sweep();
    expect(first).toMatchObject({ runsPurged: 0, failures: 2 });
    expect(store.runs.has(newer)).toBe(true);

    // The next sweep leaves the failing ones out and reaches the newer run.
    clock = later(5 * 60_000);
    const second = await sweeper.sweep();
    expect(second).toMatchObject({ runsPurged: 1, failures: 0 });
    expect(store.runs.has(newer)).toBe(false);
    expect(store.runs.has(RUN)).toBe(true);

    // Once their backoff passes, they are tried again.
    objects.failing.clear();
    clock = later(5 * 60_000 + CLOUD_RUN_RETENTION_FAILURE_BACKOFF_MS);
    const third = await sweeper.sweep();
    expect(third).toMatchObject({ runsPurged: 2, failures: 0 });
    expect(store.runs.size).toBe(0);
  });

  test('deletes a due run whose recorded object is already gone from storage', async () => {
    const objects = new MemoryObjects();
    const store = new MemoryRetentionStore();
    const due = store.add(
      run(objects, {
        status: 'completed',
        retainUntil: ago(1),
        supervision: {
          phase: 'ended',
          incarnationId: null,
          lockedUntil: null,
          staging: null,
        },
        leases: [
          lease(1, {
            releasedAt: ago(DAY_MS),
            releaseReason: 'PROCESS_ENDED',
          }),
        ],
      }),
    );
    objects.objects.delete(due.checkpoints[0]?.objectKey ?? '');
    const result = await sweep(store, objects);
    expect(result).toMatchObject({ runsPurged: 1, failures: 0 });
    expect(store.runs.has(RUN)).toBe(false);
  });

  test('deletes nothing of a due run whose supervision still releases it', () => {
    const facts: CloudRunCleanupFacts = {
      operationId: RUN,
      terminal: true,
      retainUntil: ago(1),
      supervision: {
        phase: 'releasing',
        incarnationId: `${RUN}.2`,
        claimedUntil: null,
        staged: true,
      },
      delegationIds: [DELEGATION],
      leases: [
        {
          key: 1,
          leaseEpoch: 2,
          releasedAt: ago(DAY_MS),
          expiresAt: ago(DAY_MS),
          openCredentials: 0,
        },
      ],
      checkpoints: [{ key: 9, objectKey: key(DELEGATION, 2, 'checkpoint') }],
      strayObjectKeys: [],
    };
    // Its epoch is released, but its sandbox delete may still be pending:
    // deleting the run would lose the supervision that keeps asking.
    expect(planCloudRunCleanup(facts, NOW)).toEqual({
      releaseLeases: [],
      revokeCredentials: [],
      clearStaging: false,
      fenced: false,
      deleteCheckpoints: [],
      purge: false,
    });
  });

  test('the worker sweeps on its interval until shutdown and survives a failed sweep', async () => {
    const controller = new AbortController();
    const sweeps: number[] = [];
    const sleeps: number[] = [];
    const errors: unknown[] = [];
    await runCloudRunRetentionLoop({
      signal: controller.signal,
      intervalMs: 300_000,
      logger: {
        info: () => undefined,
        warn: () => undefined,
        error: (...logged: unknown[]) => {
          errors.push(logged);
        },
      } as never,
      sweep: async () => {
        sweeps.push(sweeps.length);
        if (sweeps.length === 1) throw new Error('Database is down.');
        return { runsPurged: 1 };
      },
      sleep: async (ms) => {
        sleeps.push(ms);
        if (sleeps.length === 3) controller.abort();
      },
    });
    expect(sweeps).toHaveLength(3);
    expect(sleeps).toEqual([300_000, 300_000, 300_000]);
    expect(errors).toHaveLength(1);
  });
});
