import { createHash } from 'node:crypto';
import {
  WORKER_PIPELINE_DATA_CHUNK_MAX_BYTES,
  type WorkerPipelineExecution,
} from '@canopy/protocol/canopy-core';
import {
  CloudRunPipelineDataCorruptError,
  checkpointCloudRunWithData,
  cloudRunPipelineDataOf,
  restoreCloudRunPipelineData,
  saveCloudRunPipelineData,
  type CloudRunPipelineData,
  type CloudRunPipelineDataRecords,
  type CloudRunPipelineDataRunner,
} from '../cloud-run-pipeline-data';
import {
  CloudRunRedactionError,
  createCloudRunRedactionGuard,
} from '../cloud-run-redaction';
import {
  WebCoreStaleLeaseEpochError,
  webCoreRunKeepsPipelineData,
  type WebCoreExecutionEventInput,
  type WebCoreOperationView,
  type WebCorePipelineDataRecord,
} from '../run-records';

jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/uploads/private-object-storage', () => ({}));

const SECRET = 'hosted-secret-canary-6317';
const OWNER_ID = '0b5c7a1e-2f3d-4c6b-8a9e-1d2c3b4a5f60';
const OWNER = `org:${OWNER_ID}`;
const DATA: CloudRunPipelineData = {
  key: {
    ownerKind: 'organization',
    ownerId: OWNER_ID,
    definitionSource: 'shared',
    definitionId: 'memory-learning',
  },
  owner: OWNER,
  pipelineId: 'memory-learning',
};
const OPTIONS = {
  sourceRuntime: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
  guard: createCloudRunRedactionGuard([SECRET]),
};
const sha256 = (bytes: Uint8Array) =>
  createHash('sha256').update(bytes).digest('hex');

let objects: Map<string, Uint8Array>;
let saved: WebCorePipelineDataRecord | null;
let events: WebCoreExecutionEventInput[];
let superseded: boolean;
const records: CloudRunPipelineDataRecords = {
  get: async () => saved,
  record: async (fence, _key, reference) => {
    if (superseded)
      throw new WebCoreStaleLeaseEpochError(fence, 'superseded', 2);
    const replaced = saved?.objectKey ?? null;
    saved = {
      ...reference,
      generation: (saved?.generation ?? 0) + 1,
      operationId: fence.delegationId,
      updatedAt: '2026-11-11T00:00:00.000Z',
    };
    return { generation: saved.generation, replaced };
  },
  appendEvents: async (_fence, _runtime, added) => events.push(...added),
};
const deps = {
  records,
  objects: {
    put: async (key: string, bytes: Uint8Array) => {
      objects.set(key, Buffer.from(bytes));
    },
    read: async (key: string) => {
      const bytes = objects.get(key);
      if (!bytes) throw new Error('No such object.');
      return bytes;
    },
    delete: async (key: string) => {
      objects.delete(key);
    },
  },
};

function startRun(content = '') {
  let data = Buffer.from(content);
  let staged = Buffer.alloc(0);
  const runner: CloudRunPipelineDataRunner = {
    fence: {
      delegationId: '5a1f0c3e-7a4b-4c2d-9e6f-000000000001',
      leaseEpoch: 1,
    },
    importPipelineData: async ({
      owner,
      pipelineId,
      archive,
      offset,
      chunk,
    }) => {
      expect([owner, pipelineId]).toEqual([OWNER, DATA.pipelineId]);
      staged = Buffer.concat([
        staged.subarray(0, offset),
        Buffer.from(chunk, 'base64'),
      ]);
      const complete = sha256(staged) === archive.sha256;
      if (complete) data = staged;
      return { received: staged.byteLength, complete };
    },
    exportPipelineData: async ({ snapshot }) => {
      const offset = snapshot?.offset ?? 0;
      const end = offset + WORKER_PIPELINE_DATA_CHUNK_MAX_BYTES;
      return {
        archive: { sha256: sha256(data), byteSize: data.byteLength },
        offset,
        chunk: data.subarray(offset, end).toString('base64'),
        complete: end >= data.byteLength,
      };
    },
    checkpoint: jest.fn(async (executionId) => {
      data = Buffer.from(`${data.toString()} drained`);
      return Object({ execution: { executionId, status: 'paused' } });
    }),
  };
  return {
    runner,
    learn: (entry: string) => {
      data = Buffer.from(`${data.toString()}${entry}\n`);
    },
    knows: () => data.toString(),
    save: () =>
      saveCloudRunPipelineData(
        runner,
        DATA,
        { ...OPTIONS, reason: 'run_end' },
        deps,
      ),
    restore: () => restoreCloudRunPipelineData(runner, DATA, deps),
  };
}

beforeEach(() => {
  objects = new Map();
  saved = null;
  events = [];
  superseded = false;
});

it('each run of a workflow starts with what the runs before it saved, however large', async () => {
  const first = startRun();
  expect(await first.restore()).toEqual({ restored: false });
  first.learn('one'.repeat(WORKER_PIPELINE_DATA_CHUNK_MAX_BYTES));
  const byteSize = first.knows().length;
  expect(await first.save()).toEqual({ generation: 1, byteSize });

  const second = startRun();
  expect(await second.restore()).toEqual({
    restored: true,
    generation: 1,
    byteSize,
  });
  second.learn('two');
  await second.save();
  const third = startRun();
  await third.restore();
  expect(third.knows() === `${first.knows()}two\n`).toBe(true);

  expect([...objects.keys()]).toEqual([saved?.objectKey]);
  expect(saved?.objectKey).toMatch(
    /^web-core-pipeline-data\/[0-9a-f]{64}\/[0-9a-f]{64}\/[0-9a-f-]{36}$/,
  );
  expect(events).toMatchObject([
    { type: 'pipeline_data', payload: { generation: 1 } },
    {
      type: 'pipeline_data',
      payload: { reason: 'run_end', generation: 2, byteSize: byteSize + 4 },
    },
  ]);
});

it('a paused run resumes with the data it had once it stopped', async () => {
  const { execution } = await checkpointCloudRunWithData(
    startRun('working').runner,
    DATA,
    { executionId: 'run-1', drainMs: 0, idempotencyKey: 'checkpoint-1' },
    OPTIONS,
    deps,
  );
  expect(execution.status).toBe('paused');
  expect(saved).toMatchObject({ reason: 'checkpoint' });
  const next = startRun();
  await next.restore();
  expect(next.knows()).toBe('working drained');
});

it.each([
  [
    'data with a secret of the run',
    CloudRunRedactionError,
    `token ${SECRET}`,
    false,
  ],
  [
    'the late save of a replaced attempt',
    WebCoreStaleLeaseEpochError,
    'late',
    true,
  ],
])(
  'refuses %s, and keeps the last save',
  async (_what, refusal, data, late) => {
    const run = startRun('safe');
    await run.save();
    const kept = saved;
    superseded = late;
    run.learn(data);
    await expect(run.save()).rejects.toBeInstanceOf(refusal);
    expect(saved).toBe(kept);
    expect([...objects.keys()]).toEqual([kept?.objectKey]);
    expect(events).toHaveLength(1);
  },
);

it('never starts a run from damaged or half-restored data', async () => {
  await startRun('saved').save();
  const interrupted = startRun();
  interrupted.runner.importPipelineData = async () => ({
    received: 5,
    complete: false,
  });
  await expect(interrupted.restore()).rejects.toThrow(
    'did not finish restoring',
  );
  objects.set(saved?.objectKey ?? '', Buffer.from('other'));
  const next = startRun();
  await expect(next.restore()).rejects.toBeInstanceOf(
    CloudRunPipelineDataCorruptError,
  );
  expect(next.knows()).toBe('');
});

it('restores the newer save when one lands while a run is starting', async () => {
  await startRun('older').save();
  const stale = saved;
  await startRun('newer').save();
  const next = startRun();
  const get = jest.spyOn(records, 'get').mockResolvedValueOnce(stale);
  expect(await next.restore()).toMatchObject({ generation: 2 });
  get.mockRestore();
  expect(next.knows()).toBe('newer');
});

it('data belongs to one owner and one workflow, shared by a project’s worktrees but not by projects', () => {
  const [projectA, projectB, worktreeId] = ['a1', 'b2', 'c3'].map(
    (end) => `00000000-0000-4000-8000-0000000000${end}`,
  );
  const shared = {
    version: 1,
    definitionId: 'memory-learning',
    source: 'shared',
    owner: OWNER,
  };
  const inProject = (location?: object) => ({
    ...shared,
    definitionId: 'project--check.yaml',
    source: 'project',
    ...(location ? { location } : {}),
  });
  const dataOf = (
    startParams: object | null,
  ): ReturnType<typeof cloudRunPipelineDataOf> =>
    Reflect.apply(cloudRunPipelineDataOf, undefined, [
      {
        record: { owner: { kind: 'organization', id: OWNER_ID } },
        startParams,
      },
    ]);
  const folderA = inProject({ kind: 'project', projectId: projectA });
  const folderB = inProject({ kind: 'project', projectId: projectB });
  const worktree = { kind: 'worktree', projectId: projectA, worktreeId };

  expect(dataOf(shared)).toEqual(DATA);
  expect(dataOf(null)).toBeNull();
  expect(dataOf(inProject())).toBeNull();
  const inA = dataOf(folderA);
  if (!inA) throw new Error('no project data');
  expect(inA.pipelineId).toBe('project--check.yaml');
  expect(inA.key.definitionId).toMatch(
    new RegExp(`^${projectA}/[0-9a-f]{64}$`),
  );
  expect(dataOf(inProject(worktree))).toEqual(inA);

  const keeps = (startParams: object, ownerId = OWNER_ID) =>
    webCoreRunKeepsPipelineData(
      { ownerKind: 'organization', ownerId, startParams },
      inA.key,
    );
  expect(keeps(folderA)).toBe(true);
  expect(keeps(folderB)).toBe(false);
  expect(keeps(shared)).toBe(false);
  expect(keeps(folderA, projectB)).toBe(false);
});
