// CAN-6317 (cloud pipelines CP-35): a cloud pipeline's data lasts across
// runs. The web core restores the archive it saved for the run owner and
// pipeline on each new runner incarnation before the start, and saves it
// again after a checkpoint and when the run ends, through object storage,
// the redaction guard and the lease fence. A fake runner stands in for the
// sandbox: each incarnation starts with nothing on its own disk.

// The run records are reached only through the ports below.
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/uploads/private-object-storage', () => ({
  writePrivateObject: () => Promise.reject(new Error('Use the test store.')),
  readPrivateObject: () => Promise.reject(new Error('Use the test store.')),
  deletePrivateObject: () => Promise.reject(new Error('Use the test store.')),
}));

import { createHash } from 'node:crypto';
import {
  WORKER_PIPELINE_DATA_CHUNK_MAX_BYTES,
  type WorkerPipelineDataExportParams,
  type WorkerPipelineDataExportResult,
  type WorkerPipelineDataImportParams,
  type WorkerPipelineDataImportResult,
  type WorkerPipelineExecution,
} from '@canopy/protocol/canopy-core';
import {
  CloudRunPipelineDataCorruptError,
  checkpointCloudRunWithData,
  cloudRunPipelineDataOf,
  restoreCloudRunPipelineData,
  saveCloudRunPipelineData,
  type CloudRunPipelineData,
  type CloudRunPipelineDataObjects,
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
  type WebCoreLeaseFence,
  type WebCoreObjectReference,
  type WebCoreOperationView,
  type WebCorePipelineDataKey,
  type WebCorePipelineDataRecord,
} from '../run-records';

const SECRET = 'hosted-secret-canary-6317';
const RUNTIME = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const OWNER = 'org:0b5c7a1e-2f3d-4c6b-8a9e-1d2c3b4a5f60';
const DATA: CloudRunPipelineData = {
  key: {
    ownerKind: 'organization',
    ownerId: '0b5c7a1e-2f3d-4c6b-8a9e-1d2c3b4a5f60',
    definitionSource: 'shared',
    definitionId: 'memory-learning',
  },
  owner: OWNER,
  pipelineId: 'memory-learning',
};
const guard = createCloudRunRedactionGuard([SECRET]);

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * One runner incarnation: what its imports restored and its run wrote,
 * moved in chunks as the runner moves them. The archive here is the
 * learned entries as JSON lines; the web core never reads it.
 */
class FakeRunner implements CloudRunPipelineDataRunner {
  data = Buffer.alloc(0);
  readonly calls: string[] = [];
  #staging: Buffer[] = [];
  #snapshot: Buffer | null = null;

  constructor(readonly fence: WebCoreLeaseFence) {}

  importPipelineData(
    params: WorkerPipelineDataImportParams,
  ): Promise<WorkerPipelineDataImportResult> {
    this.calls.push(`import:${String(params.offset)}`);
    expect(params).toMatchObject({
      owner: OWNER,
      pipelineId: 'memory-learning',
    });
    if (params.offset === 0) this.#staging = [];
    this.#staging.push(Buffer.from(params.chunk, 'base64'));
    const received = Buffer.concat(this.#staging);
    expect(received.byteLength).toBe(
      params.offset + Buffer.from(params.chunk, 'base64').byteLength,
    );
    const complete = received.byteLength === params.archive.byteSize;
    if (complete) {
      expect(sha256(received)).toBe(params.archive.sha256);
      this.data = received;
    }
    return Promise.resolve({ received: received.byteLength, complete });
  }

  exportPipelineData(
    params: WorkerPipelineDataExportParams,
  ): Promise<WorkerPipelineDataExportResult> {
    const offset = params.snapshot?.offset ?? 0;
    this.calls.push(`export:${String(offset)}`);
    if (!params.snapshot) this.#snapshot = Buffer.from(this.data);
    const snapshot = this.#snapshot ?? Buffer.alloc(0);
    const end = Math.min(
      offset + WORKER_PIPELINE_DATA_CHUNK_MAX_BYTES,
      snapshot.byteLength,
    );
    return Promise.resolve({
      archive: { sha256: sha256(snapshot), byteSize: snapshot.byteLength },
      offset,
      chunk: snapshot.subarray(offset, end).toString('base64'),
      complete: end === snapshot.byteLength,
    });
  }

  checkpoint(
    executionId: string,
  ): Promise<{ execution: WorkerPipelineExecution }> {
    this.calls.push(`checkpoint:${executionId}`);
    return Promise.resolve({
      execution: { executionId, status: 'paused' } as WorkerPipelineExecution,
    });
  }

  /** The memory learning run: recall what it holds, then learn one entry. */
  runMemoryLearning(entry: string): string[] {
    const recalled = this.data.byteLength
      ? this.data.toString('utf8').trim().split('\n')
      : [];
    this.data = Buffer.from([...recalled, entry].join('\n') + '\n');
    return recalled;
  }
}

class MemoryObjects implements CloudRunPipelineDataObjects {
  readonly objects = new Map<string, Uint8Array>();

  put(key: string, bytes: Uint8Array): Promise<void> {
    this.objects.set(key, Buffer.from(bytes));
    return Promise.resolve();
  }

  read(key: string): Promise<Uint8Array> {
    const bytes = this.objects.get(key);
    return bytes
      ? Promise.resolve(bytes)
      : Promise.reject(new Error('No such object.'));
  }

  delete(key: string): Promise<void> {
    this.objects.delete(key);
    return Promise.resolve();
  }
}

class MemoryRecords implements CloudRunPipelineDataRecords {
  saved: WebCorePipelineDataRecord | null = null;
  readonly events: WebCoreExecutionEventInput[] = [];
  /** The lease epoch of each delegation that is current. */
  readonly epochs = new Map<string, number>();

  get(key: WebCorePipelineDataKey): Promise<WebCorePipelineDataRecord | null> {
    expect(key).toEqual(DATA.key);
    return Promise.resolve(this.saved);
  }

  record(
    fence: WebCoreLeaseFence,
    key: WebCorePipelineDataKey,
    saved: WebCoreObjectReference & { readonly reason: string },
  ): Promise<{ generation: number; replaced: string | null }> {
    expect(key).toEqual(DATA.key);
    const current = this.epochs.get(fence.delegationId) ?? fence.leaseEpoch;
    if (current !== fence.leaseEpoch)
      return Promise.reject(
        new WebCoreStaleLeaseEpochError(fence, 'superseded', current),
      );
    const replaced = this.saved?.objectKey ?? null;
    this.saved = {
      ...saved,
      generation: (this.saved?.generation ?? 0) + 1,
      operationId: fence.delegationId,
      updatedAt: '2026-11-11T00:00:00.000Z',
    };
    return Promise.resolve({ generation: this.saved.generation, replaced });
  }

  appendEvents(
    _fence: WebCoreLeaseFence,
    runtime: string,
    events: readonly WebCoreExecutionEventInput[],
  ): Promise<unknown> {
    expect(runtime).toBe(RUNTIME);
    this.events.push(...events);
    return Promise.resolve({ duplicates: [] });
  }
}

function fence(n: number): WebCoreLeaseFence {
  return {
    delegationId: `5a1f0c3e-7a4b-4c2d-9e6f-00000000000${String(n)}`,
    leaseEpoch: 1,
  };
}

describe('cloud pipeline data across runs (CAN-6317)', () => {
  it('lets the memory learning example accumulate across two cloud runs on new incarnations', async () => {
    const objects = new MemoryObjects();
    const records = new MemoryRecords();
    const deps = { objects, records };

    // The first run has nothing saved, so its incarnation starts empty.
    const first = new FakeRunner(fence(1));
    expect(await restoreCloudRunPipelineData(first, DATA, deps)).toEqual({
      restored: false,
    });
    expect(first.runMemoryLearning('pattern one')).toEqual([]);
    expect(
      await saveCloudRunPipelineData(
        first,
        DATA,
        { sourceRuntime: RUNTIME, reason: 'run_end', guard },
        deps,
      ),
    ).toEqual({ generation: 1, byteSize: first.data.byteLength });

    // The second run's incarnation is a new sandbox: it is restored first.
    const second = new FakeRunner(fence(2));
    expect(await restoreCloudRunPipelineData(second, DATA, deps)).toEqual({
      restored: true,
      generation: 1,
      byteSize: first.data.byteLength,
    });
    expect(second.runMemoryLearning('pattern two')).toEqual(['pattern one']);
    await saveCloudRunPipelineData(
      second,
      DATA,
      { sourceRuntime: RUNTIME, reason: 'run_end', guard },
      deps,
    );

    // A third incarnation sees both runs' learning.
    const third = new FakeRunner(fence(3));
    await restoreCloudRunPipelineData(third, DATA, deps);
    expect(third.runMemoryLearning('pattern three')).toEqual([
      'pattern one',
      'pattern two',
    ]);

    // Only the latest save is kept, under the owner's and pipeline's keys,
    // and each run's log names the save.
    expect(records.saved).toMatchObject({ generation: 2, reason: 'run_end' });
    expect([...objects.objects.keys()]).toEqual([records.saved?.objectKey]);
    expect(records.saved?.objectKey).toMatch(
      /^web-core-pipeline-data\/[0-9a-f]{64}\/[0-9a-f]{64}\/[0-9a-f-]{36}$/,
    );
    expect(records.saved?.objectKey).not.toContain('memory-learning');
    expect(records.events.map((event) => event.type)).toEqual([
      'pipeline_data',
      'pipeline_data',
    ]);
    expect(records.events[1]?.payload).toEqual({
      reason: 'run_end',
      generation: 2,
      byteSize: second.data.byteLength,
    });
  });

  it('moves data larger than one relay frame in chunks both ways', async () => {
    const objects = new MemoryObjects();
    const records = new MemoryRecords();
    const deps = { objects, records };
    const first = new FakeRunner(fence(1));
    first.data = Buffer.alloc(2 * WORKER_PIPELINE_DATA_CHUNK_MAX_BYTES + 5, 3);
    await saveCloudRunPipelineData(
      first,
      DATA,
      { sourceRuntime: RUNTIME, reason: 'run_end', guard },
      deps,
    );
    const chunk = WORKER_PIPELINE_DATA_CHUNK_MAX_BYTES;
    expect(first.calls).toEqual([
      'export:0',
      `export:${String(chunk)}`,
      `export:${String(2 * chunk)}`,
    ]);
    const second = new FakeRunner(fence(2));
    await restoreCloudRunPipelineData(second, DATA, deps);
    expect(second.calls).toEqual([
      'import:0',
      `import:${String(chunk)}`,
      `import:${String(2 * chunk)}`,
    ]);
    expect(second.data.equals(first.data)).toBe(true);
  });

  it('saves after a checkpoint, so the next incarnation resumes with the paused run’s data', async () => {
    const objects = new MemoryObjects();
    const records = new MemoryRecords();
    const runner = new FakeRunner(fence(1));
    runner.runMemoryLearning('before the rollover');
    const result = await checkpointCloudRunWithData(
      runner,
      DATA,
      { executionId: 'run-1', drainMs: 0, idempotencyKey: 'checkpoint-1' },
      { sourceRuntime: RUNTIME, guard },
      { objects, records },
    );
    expect(result.execution.status).toBe('paused');
    expect(runner.calls).toEqual(['checkpoint:run-1', 'export:0']);
    expect(records.saved).toMatchObject({ reason: 'checkpoint' });
    const next = new FakeRunner(fence(2));
    await restoreCloudRunPipelineData(next, DATA, { objects, records });
    expect(next.data.toString('utf8')).toBe('before the rollover\n');
  });

  it('stores nothing that carries a secret value of the run and keeps the last save', async () => {
    const objects = new MemoryObjects();
    const records = new MemoryRecords();
    const deps = { objects, records };
    const runner = new FakeRunner(fence(1));
    runner.runMemoryLearning('safe');
    await saveCloudRunPipelineData(
      runner,
      DATA,
      { sourceRuntime: RUNTIME, reason: 'run_end', guard },
      deps,
    );
    const kept = records.saved;
    runner.runMemoryLearning(`token ${SECRET}`);
    await expect(
      saveCloudRunPipelineData(
        runner,
        DATA,
        { sourceRuntime: RUNTIME, reason: 'run_end', guard },
        deps,
      ),
    ).rejects.toBeInstanceOf(CloudRunRedactionError);
    expect(records.saved).toBe(kept);
    expect([...objects.objects.keys()]).toEqual([kept?.objectKey]);
  });

  it('refuses a superseded incarnation’s save and gives its object back', async () => {
    const objects = new MemoryObjects();
    const records = new MemoryRecords();
    const stale = fence(1);
    records.epochs.set(stale.delegationId, 2);
    const runner = new FakeRunner(stale);
    runner.runMemoryLearning('late');
    await expect(
      saveCloudRunPipelineData(
        runner,
        DATA,
        { sourceRuntime: RUNTIME, reason: 'run_end', guard },
        { objects, records },
      ),
    ).rejects.toBeInstanceOf(WebCoreStaleLeaseEpochError);
    expect(objects.objects.size).toBe(0);
    expect(records.saved).toBeNull();
    expect(records.events).toEqual([]);
  });

  it('restores nothing from an object that does not match its record', async () => {
    const objects = new MemoryObjects();
    const records = new MemoryRecords();
    const runner = new FakeRunner(fence(1));
    runner.runMemoryLearning('saved');
    await saveCloudRunPipelineData(
      runner,
      DATA,
      { sourceRuntime: RUNTIME, reason: 'run_end', guard },
      { objects, records },
    );
    objects.objects.set(records.saved?.objectKey ?? '', Buffer.from('changed'));
    const next = new FakeRunner(fence(2));
    await expect(
      restoreCloudRunPipelineData(next, DATA, { objects, records }),
    ).rejects.toBeInstanceOf(CloudRunPipelineDataCorruptError);
    expect(next.calls).toEqual([]);
  });

  it('keys a run’s data by its accountable owner and its pinned pipeline', () => {
    const operation = {
      record: {
        owner: {
          kind: 'organization',
          id: '0b5c7a1e-2f3d-4c6b-8a9e-1d2c3b4a5f60',
        },
      },
      startParams: {
        version: 1,
        definitionId: 'memory-learning',
        source: 'shared',
        owner: OWNER,
      },
    } as unknown as WebCoreOperationView;
    expect(cloudRunPipelineDataOf(operation)).toEqual(DATA);
    expect(
      cloudRunPipelineDataOf({ ...operation, startParams: null }),
    ).toBeNull();
    // A project workflow's data is its project's (CAN-6672): two projects
    // whose workflows share a file name keep their own, and a project's
    // folder and worktree runs share one.
    const PROJECT_A = '00000000-0000-4000-8000-0000000000a1';
    const PROJECT_B = '00000000-0000-4000-8000-0000000000b2';
    const projectRun = (location: Record<string, string> | undefined) =>
      cloudRunPipelineDataOf({
        ...operation,
        startParams: {
          version: 1,
          definitionId: 'project--check.yaml',
          source: 'project',
          owner: OWNER,
          ...(location === undefined ? {} : { location }),
        },
      } as unknown as WebCoreOperationView);
    const folderA = projectRun({ kind: 'project', projectId: PROJECT_A });
    const worktreeA = projectRun({
      kind: 'worktree',
      projectId: PROJECT_A,
      worktreeId: '00000000-0000-4000-8000-0000000000c3',
    });
    const folderB = projectRun({ kind: 'project', projectId: PROJECT_B });
    expect(folderA).toMatchObject({
      key: { definitionSource: 'project' },
      // The runner still names the pipeline by its id.
      pipelineId: 'project--check.yaml',
    });
    expect(folderA?.key.definitionId).toMatch(
      new RegExp(`^${PROJECT_A}/[0-9a-f]{64}$`),
    );
    expect(worktreeA?.key).toEqual(folderA?.key);
    // The record's save guard derives the same identity, so a project
    // run's saves are kept, and refuses another project's run.
    const runOf = (projectId: string) => ({
      ownerKind: 'organization',
      ownerId: '0b5c7a1e-2f3d-4c6b-8a9e-1d2c3b4a5f60',
      startParams: {
        version: 1,
        definitionId: 'project--check.yaml',
        source: 'project',
        owner: OWNER,
        location: { kind: 'project', projectId },
      },
    });
    if (folderA === null || folderB === null) throw new Error('No keys.');
    expect(webCoreRunKeepsPipelineData(runOf(PROJECT_A), folderA.key)).toBe(
      true,
    );
    expect(webCoreRunKeepsPipelineData(runOf(PROJECT_B), folderA.key)).toBe(
      false,
    );
    expect(webCoreRunKeepsPipelineData(runOf(PROJECT_B), folderB.key)).toBe(
      true,
    );
    expect(
      webCoreRunKeepsPipelineData(
        { ...runOf(PROJECT_A), startParams: operation.startParams },
        DATA.key,
      ),
    ).toBe(true);
    expect(folderB?.key.definitionId).not.toBe(folderA?.key.definitionId);
    // A project workflow with no project keeps nothing.
    expect(projectRun(undefined)).toBeNull();
  });
  it('follows a save that replaced the object it was about to read', async () => {
    const objects = new MemoryObjects();
    const records = new MemoryRecords();
    const deps = { objects, records };
    const first = new FakeRunner(fence(1));
    first.runMemoryLearning('older');
    await saveCloudRunPipelineData(
      first,
      DATA,
      { sourceRuntime: RUNTIME, reason: 'run_end', guard },
      deps,
    );
    const stale = records.saved;
    const second = new FakeRunner(fence(2));
    second.runMemoryLearning('newer');
    // The restore read the record, then a save replaced and deleted its object.
    let reads = 0;
    const racing: CloudRunPipelineDataRecords = {
      ...records,
      get: async (key) => {
        reads += 1;
        if (reads === 1) {
          await saveCloudRunPipelineData(
            second,
            DATA,
            { sourceRuntime: RUNTIME, reason: 'run_end', guard },
            deps,
          );
          return stale;
        }
        return records.get(key);
      },
      record: records.record.bind(records),
      appendEvents: records.appendEvents.bind(records),
    };
    const next = new FakeRunner(fence(3));
    expect(
      await restoreCloudRunPipelineData(next, DATA, {
        objects,
        records: racing,
      }),
    ).toMatchObject({ restored: true, generation: 2 });
    expect(next.data.toString('utf8')).toBe('newer\n');
  });

  it('reports no restore until the runner unpacked the archive', async () => {
    const objects = new MemoryObjects();
    const records = new MemoryRecords();
    const runner = new FakeRunner(fence(1));
    runner.runMemoryLearning('saved');
    await saveCloudRunPipelineData(
      runner,
      DATA,
      { sourceRuntime: RUNTIME, reason: 'run_end', guard },
      { objects, records },
    );
    const next = new FakeRunner(fence(2));
    // A resent last chunk while the first is still unpacking.
    next.importPipelineData = (params) =>
      Promise.resolve({
        received:
          params.offset + Buffer.from(params.chunk, 'base64').byteLength,
        complete: false,
      });
    await expect(
      restoreCloudRunPipelineData(next, DATA, { objects, records }),
    ).rejects.toThrow('did not finish restoring');
  });
});
