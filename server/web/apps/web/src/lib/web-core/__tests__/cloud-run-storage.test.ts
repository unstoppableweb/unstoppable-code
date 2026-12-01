// CAN-6170 (cloud pipelines CP-20): a cloud run's checkpoints and artifacts
// go to object storage with only their reference recorded, through the
// lease fence, and nothing that carries a known secret value of the run is
// stored at all. CAN-6421 (CP-24): each finished agent step's transcript is
// read back from the runner in chunks and kept as its `transcript` artifact.

// The run records are reached only through the ports below.
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/uploads/private-object-storage', () => ({
  writePrivateObject: () => Promise.reject(new Error('Use the test store.')),
  deletePrivateObject: () => Promise.reject(new Error('Use the test store.')),
}));

import { createHash } from 'node:crypto';
import {
  CLOUD_RUN_REDACTION_MIN_LENGTH,
  CloudRunRedactionError,
  createCloudRunRedactionGuard,
} from '../cloud-run-redaction';
import {
  storeCloudRunArtifact,
  storeCloudRunCheckpoint,
  type CloudRunObjectRecords,
  type CloudRunObjectStore,
} from '../cloud-run-storage';
import {
  WebCoreStaleLeaseEpochError,
  type WebCoreExecutionEventInput,
  type WebCoreLeaseFence,
} from '../run-records';
import {
  WORKER_PIPELINE_DATA_CHUNK_MAX_BYTES,
  type WorkerPipelineExecutionTranscriptExportParams,
  type WorkerPipelineExecutionTranscriptExportResult,
} from '@canopy/protocol/canopy-core';
import { CloudRunnerCallError } from '../cloud-runner-binding';
import {
  cloudRunTranscriptSteps,
  saveCloudRunTranscripts,
  type CloudRunTranscriptRunner,
} from '../cloud-run-transcripts';

const FENCE: WebCoreLeaseFence = {
  delegationId: '5a1f0c3e-7a4b-4c2d-9e6f-0123456789ab',
  leaseEpoch: 2,
};
const RUNTIME = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const SECRET = 'hosted-secret-canary-6170';

class MemoryStore implements CloudRunObjectStore {
  readonly objects = new Map<
    string,
    { bytes: Uint8Array; contentType: string }
  >();

  put(key: string, bytes: Uint8Array, contentType: string): Promise<void> {
    this.objects.set(key, { bytes, contentType });
    return Promise.resolve();
  }

  delete(key: string): Promise<void> {
    this.objects.delete(key);
    return Promise.resolve();
  }
}

type ArtifactRecord = Parameters<CloudRunObjectRecords['recordArtifact']>[1];
type CheckpointRecord = Parameters<
  CloudRunObjectRecords['recordCheckpoint']
>[1];

class MemoryRecords implements CloudRunObjectRecords {
  readonly artifacts: ArtifactRecord[] = [];
  readonly checkpoints: CheckpointRecord[] = [];
  readonly events: WebCoreExecutionEventInput[] = [];
  currentEpoch = FENCE.leaseEpoch;

  private fenced(fence: WebCoreLeaseFence): Promise<never> | null {
    return fence.leaseEpoch === this.currentEpoch
      ? null
      : Promise.reject(
          new WebCoreStaleLeaseEpochError(
            fence,
            'superseded',
            this.currentEpoch,
          ),
        );
  }

  recordArtifact(
    fence: WebCoreLeaseFence,
    artifact: ArtifactRecord,
  ): Promise<{ artifactId: string }> {
    const refused = this.fenced(fence);
    if (refused) return refused;
    this.artifacts.push(artifact);
    return Promise.resolve({
      artifactId: `artifact-${String(this.artifacts.length)}`,
    });
  }

  recordCheckpoint(
    fence: WebCoreLeaseFence,
    checkpoint: CheckpointRecord,
  ): Promise<{ checkpointId: string }> {
    const refused = this.fenced(fence);
    if (refused) return refused;
    this.checkpoints.push(checkpoint);
    return Promise.resolve({
      checkpointId: `checkpoint-${String(this.checkpoints.length)}`,
    });
  }

  appendEvents(
    fence: WebCoreLeaseFence,
    _runtime: string,
    events: readonly WebCoreExecutionEventInput[],
  ): Promise<unknown> {
    const refused = this.fenced(fence);
    if (refused) return refused;
    this.events.push(...events);
    return Promise.resolve({ duplicates: [] });
  }
}

function deps(store: MemoryStore, records: MemoryRecords) {
  return {
    guard: createCloudRunRedactionGuard([SECRET]),
    objects: store,
    records,
    now: () => new Date('2026-11-10T12:00:00.000Z'),
  };
}

describe('cloud run objects (CAN-6170)', () => {
  it('stores an artifact under the run’s epoch and records only its reference and an event', async () => {
    const store = new MemoryStore();
    const records = new MemoryRecords();
    const bytes = Buffer.from('{"summary":"ok"}', 'utf8');
    const { artifactId } = await storeCloudRunArtifact(
      FENCE,
      RUNTIME,
      {
        kind: 'report_json',
        jobId: 'j',
        stepId: 's',
        name: 'report.json',
        contentType: 'application/json',
        bytes,
      },
      deps(store, records),
    );
    const [key] = [...store.objects.keys()];
    expect(key).toMatch(
      new RegExp(
        `^web-core-runs/${FENCE.delegationId}/2/report_json/[0-9a-f-]{36}$`,
      ),
    );
    expect(records.artifacts).toEqual([
      {
        objectKey: key,
        byteSize: BigInt(bytes.byteLength),
        sha256: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
        kind: 'report_json',
        jobId: 'j',
        stepId: 's',
        name: 'report.json',
        contentType: 'application/json',
      },
    ]);
    expect(records.events).toEqual([
      expect.objectContaining({
        sourceEventId: `artifact:${artifactId}`,
        type: 'artifact',
        payload: expect.objectContaining({ artifactId, kind: 'report_json' }),
      }),
    ]);
  });

  it('stores a checkpoint with the event sequence a resume starts after', async () => {
    const store = new MemoryStore();
    const records = new MemoryRecords();
    const { checkpointId } = await storeCloudRunCheckpoint(
      FENCE,
      RUNTIME,
      {
        eventSequence: BigInt(41),
        reason: 'drained',
        bytes: Buffer.from('state'),
      },
      deps(store, records),
    );
    expect(records.checkpoints).toEqual([
      expect.objectContaining({ eventSequence: BigInt(41), reason: 'drained' }),
    ]);
    expect(records.events).toEqual([
      expect.objectContaining({
        sourceEventId: `checkpoint:${checkpointId}`,
        type: 'checkpoint',
        payload: expect.objectContaining({ eventSequence: '41' }),
      }),
    ]);
    expect(store.objects.size).toBe(1);
  });

  it('deletes the object again when the fence refuses its record', async () => {
    const store = new MemoryStore();
    const records = new MemoryRecords();
    records.currentEpoch = FENCE.leaseEpoch + 1;
    await expect(
      storeCloudRunCheckpoint(
        FENCE,
        RUNTIME,
        { eventSequence: BigInt(1), reason: 'paused', bytes: Buffer.from('x') },
        deps(store, records),
      ),
    ).rejects.toBeInstanceOf(WebCoreStaleLeaseEpochError);
    expect(store.objects.size).toBe(0);
    expect(records.events).toEqual([]);
  });

  it('keeps the object when the record’s outcome is unknown', async () => {
    const store = new MemoryStore();
    const records = new MemoryRecords();
    // As when the commit landed but its answer was lost.
    records.recordArtifact = () =>
      Promise.reject(new Error('Connection reset during commit.'));
    await expect(
      storeCloudRunArtifact(
        FENCE,
        RUNTIME,
        {
          kind: 'report',
          contentType: 'text/markdown',
          bytes: Buffer.from('report', 'utf8'),
        },
        deps(store, records),
      ),
    ).rejects.toThrow('Connection reset during commit.');
    expect(store.objects.size).toBe(1);
  });

  it('stores nothing that carries a known secret value of the run', async () => {
    const store = new MemoryStore();
    const records = new MemoryRecords();
    await expect(
      storeCloudRunArtifact(
        FENCE,
        RUNTIME,
        {
          kind: 'output',
          contentType: 'text/plain',
          bytes: Buffer.from(`leaked ${SECRET} here`, 'utf8'),
        },
        deps(store, records),
      ),
    ).rejects.toBeInstanceOf(CloudRunRedactionError);
    expect(store.objects.size).toBe(0);
    expect(records.artifacts).toEqual([]);
    expect(records.events).toEqual([]);
  });
});

describe('the cloud run redaction guard (CAN-6170)', () => {
  it('finds a known value in any string, key or byte range, at any depth', () => {
    const guard = createCloudRunRedactionGuard([SECRET]);
    expect(guard.carriesSecret({ a: [{ b: `x${SECRET}y` }] })).toBe(true);
    expect(guard.carriesSecret({ [SECRET]: 1 })).toBe(true);
    expect(guard.carriesSecret({ a: ['clean', 1, null, true] })).toBe(false);
    expect(guard.bytesCarrySecret(Buffer.from(`..${SECRET}..`))).toBe(true);
    expect(guard.bytesCarrySecret(Buffer.from('clean'))).toBe(false);
  });

  it('ignores values too short to be masked, as the engine does', () => {
    const short = 'x'.repeat(CLOUD_RUN_REDACTION_MIN_LENGTH - 1);
    const guard = createCloudRunRedactionGuard([short]);
    expect(guard.carriesSecret(`contains ${short}`)).toBe(false);
    expect(guard.bytesCarrySecret(Buffer.from(short))).toBe(false);
  });
});

describe('cloud run object metadata (CAN-6170)', () => {
  it('stores nothing whose name, step or reason carries a known secret value', async () => {
    const store = new MemoryStore();
    const records = new MemoryRecords();
    await expect(
      storeCloudRunArtifact(
        FENCE,
        RUNTIME,
        {
          kind: 'report',
          name: `report-${SECRET}.md`,
          contentType: 'text/markdown',
          bytes: Buffer.from('clean', 'utf8'),
        },
        deps(store, records),
      ),
    ).rejects.toBeInstanceOf(CloudRunRedactionError);
    await expect(
      storeCloudRunArtifact(
        FENCE,
        RUNTIME,
        {
          kind: 'report',
          stepId: SECRET,
          contentType: 'text/markdown',
          bytes: Buffer.from('clean', 'utf8'),
        },
        deps(store, records),
      ),
    ).rejects.toBeInstanceOf(CloudRunRedactionError);
    await expect(
      storeCloudRunCheckpoint(
        FENCE,
        RUNTIME,
        { eventSequence: BigInt(1), reason: SECRET, bytes: Buffer.from('x') },
        deps(store, records),
      ),
    ).rejects.toBeInstanceOf(CloudRunRedactionError);
    expect(store.objects.size).toBe(0);
    expect(records.artifacts).toEqual([]);
    expect(records.checkpoints).toEqual([]);
    expect(records.events).toEqual([]);
  });
});

/**
 * A runner's transcript export over in-memory files, by `<job>/<step>`. A
 * file changed while a read continues answers `transcriptSnapshotGone`.
 */
class TranscriptRunner implements CloudRunTranscriptRunner {
  readonly fence = FENCE;
  readonly calls: WorkerPipelineExecutionTranscriptExportParams[] = [];

  constructor(
    readonly files: Map<string, Buffer>,
    private readonly chunkBytes = WORKER_PIPELINE_DATA_CHUNK_MAX_BYTES,
  ) {}

  exportTranscript(
    params: WorkerPipelineExecutionTranscriptExportParams,
  ): Promise<WorkerPipelineExecutionTranscriptExportResult> {
    this.calls.push(params);
    const bytes = this.files.get(`${params.jobId}/${params.stepId}`);
    if (bytes === undefined)
      return Promise.reject(
        new CloudRunnerCallError({
          kind: 'not_found',
          code: 'worker.pipeline.transcriptNotFound',
          message: 'This step has no transcript.',
          retry: { kind: 'never' },
        }),
      );
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    if (params.snapshot !== undefined && params.snapshot.sha256 !== sha256)
      return Promise.reject(
        new CloudRunnerCallError({
          kind: 'failed_precondition',
          code: 'worker.pipeline.transcriptSnapshotGone',
          message: "This step's transcript changed. Export it again.",
          retry: { kind: 'never' },
        }),
      );
    const offset = params.snapshot?.offset ?? 0;
    const chunk = bytes.subarray(offset, offset + this.chunkBytes);
    return Promise.resolve({
      transcript: { sha256, byteSize: bytes.byteLength },
      offset,
      chunk: chunk.toString('base64'),
      complete: offset + chunk.byteLength >= bytes.byteLength,
    });
  }
}

describe('cloud run agent step transcripts (CAN-6421)', () => {
  const EXECUTION = '3f8a2b1c-4d5e-4f60-8a9b-0c1d2e3f4a5b';
  const transcript = (reply: string): Buffer =>
    Buffer.from(
      `${JSON.stringify({ type: 'assistant', text: reply })}\n`.repeat(40),
      'utf8',
    );

  it('keeps each finished agent step’s transcript, read whole in chunks, once per digest', async () => {
    const store = new MemoryStore();
    const records = new MemoryRecords();
    const claude = transcript('a bird');
    const runner = new TranscriptRunner(
      new Map([
        ['j/claude', claude],
        ['j/codex', transcript('a wren')],
      ]),
      100,
    );
    const save = () =>
      saveCloudRunTranscripts(
        runner,
        EXECUTION,
        [
          { jobId: 'j', stepId: 'claude' },
          { jobId: 'j', stepId: 'codex' },
          { jobId: 'j', stepId: 'skipped' },
        ],
        { sourceRuntime: RUNTIME },
        {
          ...deps(store, records),
          storedDigest: (_execution, step) =>
            Promise.resolve(
              records.artifacts.find(
                (artifact) =>
                  artifact.jobId === step.jobId &&
                  artifact.stepId === step.stepId,
              )?.sha256 ?? null,
            ),
        },
      );
    expect(await save()).toEqual([
      {
        jobId: 'j',
        stepId: 'claude',
        outcome: 'stored',
        artifactId: 'artifact-1',
      },
      {
        jobId: 'j',
        stepId: 'codex',
        outcome: 'stored',
        artifactId: 'artifact-2',
      },
      { jobId: 'j', stepId: 'skipped', outcome: 'none' },
    ]);
    // Read whole, in order, each chunk continuing the same transcript.
    const claudeCalls = runner.calls.filter((call) => call.stepId === 'claude');
    expect(claudeCalls).toHaveLength(Math.ceil(claude.byteLength / 100));
    expect(claudeCalls.map((call) => call.snapshot?.offset ?? 0)).toEqual(
      claudeCalls.map((_, index) => index * 100),
    );
    const [claudeKey] = [...store.objects.keys()];
    expect(store.objects.get(claudeKey)?.bytes).toEqual(claude);
    expect(records.artifacts[0]).toMatchObject({
      kind: 'transcript',
      jobId: 'j',
      stepId: 'claude',
      name: 'transcript.jsonl',
      contentType: 'application/x-ndjson',
      sha256: `sha256:${createHash('sha256').update(claude).digest('hex')}`,
    });
    expect(records.events.map((event) => event.type)).toEqual([
      'artifact',
      'artifact',
    ]);
    // A save after the next checkpoint keeps the same transcripts once.
    expect((await save()).map((outcome) => outcome.outcome)).toEqual([
      'unchanged',
      'unchanged',
      'none',
    ]);
    expect(records.artifacts).toHaveLength(2);
  });

  it('reads a transcript that changed mid-read once more, and keeps none that carries a secret', async () => {
    const store = new MemoryStore();
    const records = new MemoryRecords();
    const files = new Map([
      ['j/claude', transcript('first')],
      ['j/leaky', transcript(`token ${SECRET}`)],
    ]);
    const runner = new TranscriptRunner(files, 100);
    const changed = transcript('recovered');
    const original = runner.exportTranscript.bind(runner);
    let swapped = false;
    runner.exportTranscript = (params) => {
      // A recovery rewrote the transcript after its first chunk.
      if (!swapped && params.snapshot !== undefined) {
        swapped = true;
        files.set('j/claude', changed);
      }
      return original(params);
    };
    expect(
      await saveCloudRunTranscripts(
        runner,
        EXECUTION,
        [
          { jobId: 'j', stepId: 'claude' },
          { jobId: 'j', stepId: 'leaky' },
        ],
        { sourceRuntime: RUNTIME },
        { ...deps(store, records), storedDigest: () => Promise.resolve(null) },
      ),
    ).toEqual([
      {
        jobId: 'j',
        stepId: 'claude',
        outcome: 'stored',
        artifactId: 'artifact-1',
      },
      { jobId: 'j', stepId: 'leaky', outcome: 'refused' },
    ]);
    expect([...store.objects.values()].map((object) => object.bytes)).toEqual([
      changed,
    ]);
    expect(records.artifacts).toHaveLength(1);
  });

  it('lists every step of a run’s detail that ended or paused, whatever agent metadata it shows', () => {
    const step = (
      stepId: string,
      status:
        | 'success'
        | 'failure'
        | 'cancelled'
        | 'paused'
        | 'skipped'
        | 'running'
        | 'pending'
        | 'waiting_for_capacity',
    ) => ({ stepId, status });
    expect(
      cloudRunTranscriptSteps({
        jobs: [
          {
            variants: [
              {
                jobId: 'build',
                steps: [
                  // A default-model agent-prompt or a planner step can show
                  // no agent metadata; the runner knows its transcript.
                  step('planner', 'success'),
                  step('failed', 'failure'),
                  step('recovering', 'paused'),
                  step('skipped', 'skipped'),
                  step('running', 'running'),
                  step('next', 'pending'),
                  step('held', 'waiting_for_capacity'),
                ],
              },
            ],
          },
          {
            variants: [
              { jobId: 'matrix-0', steps: [step('codex', 'cancelled')] },
              { jobId: 'matrix-1', steps: [step('codex', 'success')] },
            ],
          },
        ],
      }),
    ).toEqual([
      { jobId: 'build', stepId: 'planner' },
      { jobId: 'build', stepId: 'failed' },
      { jobId: 'build', stepId: 'recovering' },
      { jobId: 'build', stepId: 'skipped' },
      { jobId: 'matrix-0', stepId: 'codex' },
      { jobId: 'matrix-1', stepId: 'codex' },
    ]);
  });
});
