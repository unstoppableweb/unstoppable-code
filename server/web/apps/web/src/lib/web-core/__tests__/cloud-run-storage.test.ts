import { createHash } from 'node:crypto';
import type { WorkerPipelineExecutionTranscriptExportParams } from '@canopy/protocol/canopy-core';
import {
  CLOUD_RUN_REDACTION_MIN_LENGTH,
  CloudRunRedactionError,
  createCloudRunRedactionGuard,
} from '../cloud-run-redaction';
import {
  storeCloudRunArtifact,
  storeCloudRunCheckpoint,
  type CloudRunArtifactInput,
  type CloudRunObjectRecords,
} from '../cloud-run-storage';
import {
  cloudRunTranscriptSteps,
  saveCloudRunTranscripts,
} from '../cloud-run-transcripts';
import { CloudRunnerCallError } from '../cloud-runner-binding';
import {
  WebCoreStaleLeaseEpochError,
  type WebCoreExecutionEventInput,
  type WebCoreLeaseFence,
} from '../run-records';

jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/uploads/private-object-storage', () => ({}));

const FENCE: WebCoreLeaseFence = {
  delegationId: '5a1f0c3e-7a4b-4c2d-9e6f-0123456789ab',
  leaseEpoch: 2,
};
const RUNTIME = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const SECRET = 'hosted-secret-canary-6170';
const digest = (bytes: Uint8Array) =>
  createHash('sha256').update(bytes).digest('hex');

type Saved<Name extends 'recordArtifact' | 'recordCheckpoint'> = Parameters<
  CloudRunObjectRecords[Name]
>[1];

function storage(refusal?: Error) {
  const objects = new Map<string, Uint8Array>();
  const artifacts: Saved<'recordArtifact'>[] = [];
  const checkpoints: Saved<'recordCheckpoint'>[] = [];
  const events: WebCoreExecutionEventInput[] = [];
  const records: CloudRunObjectRecords = {
    recordArtifact: async (_fence, artifact) => {
      if (refusal) throw refusal;
      return { artifactId: `artifact-${artifacts.push(artifact)}` };
    },
    recordCheckpoint: async (_fence, checkpoint) => {
      if (refusal) throw refusal;
      return { checkpointId: `checkpoint-${checkpoints.push(checkpoint)}` };
    },
    appendEvents: async (_fence, _runtime, added) => events.push(...added),
  };
  const deps = {
    guard: createCloudRunRedactionGuard([SECRET]),
    records,
    objects: {
      put: async (key: string, bytes: Uint8Array) => {
        objects.set(key, bytes);
      },
      delete: async (key: string) => {
        objects.delete(key);
      },
    },
  };
  return {
    objects,
    artifacts,
    checkpoints,
    events,
    deps,
    artifact: (change: Partial<CloudRunArtifactInput> = {}) =>
      storeCloudRunArtifact(
        FENCE,
        RUNTIME,
        {
          kind: 'report',
          jobId: 'j',
          stepId: 's',
          name: 'report.md',
          contentType: 'text/markdown',
          bytes: Buffer.from('clean'),
          ...change,
        },
        deps,
      ),
    checkpoint: (reason = 'drained') =>
      storeCloudRunCheckpoint(
        FENCE,
        RUNTIME,
        { eventSequence: BigInt(41), reason, bytes: Buffer.from('state') },
        deps,
      ),
  };
}

describe('what a cloud run stores', () => {
  it('is kept under the run and its attempt, and shown in its history', async () => {
    const run = storage();
    await run.artifact();
    await run.checkpoint();
    const [report, state] = [...run.objects.keys()];
    const folder = `web-core-runs/${FENCE.delegationId}/2`;
    expect(report).toMatch(new RegExp(`^${folder}/report/[0-9a-f-]{36}$`));
    expect(state).toMatch(new RegExp(`^${folder}/checkpoint/[0-9a-f-]{36}$`));
    expect(run.artifacts).toEqual([
      {
        objectKey: report,
        byteSize: BigInt(5),
        sha256: `sha256:${digest(Buffer.from('clean'))}`,
        kind: 'report',
        jobId: 'j',
        stepId: 's',
        name: 'report.md',
        contentType: 'text/markdown',
      },
    ]);
    expect(run.checkpoints).toMatchObject([
      { objectKey: state, eventSequence: BigInt(41), reason: 'drained' },
    ]);
    expect(run.events).toMatchObject([
      {
        sourceEventId: 'artifact:artifact-1',
        type: 'artifact',
        payload: { artifactId: 'artifact-1', kind: 'report' },
      },
      {
        sourceEventId: 'checkpoint:checkpoint-1',
        type: 'checkpoint',
        payload: { eventSequence: '41' },
      },
    ]);
  });

  it.each([
    [
      'is removed again when a newer attempt has taken over',
      new WebCoreStaleLeaseEpochError(FENCE, 'superseded', 3),
      0,
    ],
    [
      'is kept when it may have been recorded',
      new Error('Connection reset during commit.'),
      1,
    ],
  ])('%s', async (_name, refusal, kept) => {
    for (const store of ['artifact', 'checkpoint'] as const) {
      const run = storage(refusal);
      await expect(run[store]()).rejects.toBe(refusal);
      expect(run.objects.size).toBe(kept);
      expect(run.events).toEqual([]);
    }
  });

  it.each<[string, (run: ReturnType<typeof storage>) => Promise<unknown>]>([
    [
      'content',
      (run) => run.artifact({ bytes: Buffer.from(`leaked ${SECRET} here`) }),
    ],
    ['name', (run) => run.artifact({ name: `report-${SECRET}.md` })],
    ['job', (run) => run.artifact({ jobId: SECRET })],
    ['step', (run) => run.artifact({ stepId: SECRET })],
    ['checkpoint reason', (run) => run.checkpoint(SECRET)],
  ])('never has a secret of the run in its %s', async (_where, store) => {
    const run = storage();
    await expect(store(run)).rejects.toBeInstanceOf(CloudRunRedactionError);
    expect(run.objects.size).toBe(0);
    expect([...run.artifacts, ...run.checkpoints, ...run.events]).toEqual([]);
  });
});

it('a secret is found at any depth, unless it is too short for the runner to mask', () => {
  const guard = createCloudRunRedactionGuard([SECRET]);
  expect(guard.carriesSecret({ a: [{ b: `x${SECRET}y` }] })).toBe(true);
  expect(guard.carriesSecret({ [SECRET]: 1 })).toBe(true);
  expect(guard.carriesSecret({ a: ['clean', 1, null, true] })).toBe(false);
  const masked = 'x'.repeat(CLOUD_RUN_REDACTION_MIN_LENGTH);
  for (const [value, found] of [
    [masked, true],
    [masked.slice(1), false],
  ] as const) {
    const short = createCloudRunRedactionGuard([value]);
    expect(short.carriesSecret(`contains ${value}`)).toBe(found);
    expect(short.bytesCarrySecret(Buffer.from(value))).toBe(found);
  }
});

describe('agent step transcripts', () => {
  const transcript = (reply: string) =>
    Buffer.from(`${JSON.stringify({ text: reply })}\n`.repeat(40));

  const failed = (kind: 'not_found' | 'failed_precondition', code: string) =>
    new CloudRunnerCallError({
      kind,
      code: `worker.pipeline.${code}`,
      message: 'No.',
      retry: { kind: 'never' },
    });
  function saving(files: Record<string, Buffer>, onNextPage = () => undefined) {
    const run = storage();
    const exportTranscript = async ({
      stepId,
      snapshot,
    }: WorkerPipelineExecutionTranscriptExportParams) => {
      if (snapshot) onNextPage();
      const bytes = files[stepId];
      if (!bytes) throw failed('not_found', 'transcriptNotFound');
      const sha256 = digest(bytes);
      if (snapshot && snapshot.sha256 !== sha256)
        throw failed('failed_precondition', 'transcriptSnapshotGone');
      const offset = snapshot?.offset ?? 0;
      const chunk = bytes.subarray(offset, offset + 100);
      return {
        transcript: { sha256, byteSize: bytes.byteLength },
        offset,
        chunk: chunk.toString('base64'),
        complete: offset + chunk.byteLength >= bytes.byteLength,
      };
    };
    const save = async (...steps: string[]) => {
      const outcomes = await saveCloudRunTranscripts(
        { fence: FENCE, exportTranscript },
        '3f8a2b1c-4d5e-4f60-8a9b-0c1d2e3f4a5b',
        steps.map((stepId) => ({ jobId: 'j', stepId })),
        { sourceRuntime: RUNTIME },
        {
          ...run.deps,
          storedDigest: async (_execution, { stepId }) =>
            run.artifacts.find((artifact) => artifact.stepId === stepId)
              ?.sha256 ?? null,
        },
      );
      return outcomes.map(({ outcome }) => outcome);
    };
    return { run, save };
  }

  it('are saved whole, once, for each step that has one', async () => {
    const files = { claude: transcript('a bird'), codex: transcript('a wren') };
    const { run, save } = saving(files);
    const steps = ['claude', 'codex', 'skipped'];
    expect(await save(...steps)).toEqual(['stored', 'stored', 'none']);
    expect([...run.objects.values()]).toEqual([files.claude, files.codex]);
    expect(run.artifacts[0]).toMatchObject({
      kind: 'transcript',
      jobId: 'j',
      stepId: 'claude',
      name: 'transcript.jsonl',
      contentType: 'application/x-ndjson',
    });
    expect(await save(...steps)).toEqual(['unchanged', 'unchanged', 'none']);
    expect(run.artifacts).toHaveLength(2);
  });

  it('are read again if they change midway, and never saved with a secret', async () => {
    const files = {
      claude: transcript('first'),
      leaky: transcript(`token ${SECRET}`),
    };
    const latest = transcript('recovered');
    const { run, save } = saving(files, () => {
      files.claude = latest;
      return undefined;
    });
    expect(await save('claude', 'leaky')).toEqual(['stored', 'refused']);
    expect([...run.objects.values()]).toEqual([latest]);
    expect(run.artifacts).toHaveLength(1);
  });

  it('are looked for in every step that ended or paused, in every job variant', () => {
    const variant = (
      jobId: string,
      statuses: Parameters<
        typeof cloudRunTranscriptSteps
      >[0]['jobs'][0]['variants'][0]['steps'][0]['status'][],
    ) => ({
      jobId,
      steps: statuses.map((status) => ({ stepId: status, status })),
    });
    expect(
      cloudRunTranscriptSteps({
        jobs: [
          {
            variants: [
              variant('build', [
                'success',
                'failure',
                'paused',
                'skipped',
                'running',
                'pending',
                'waiting_for_capacity',
              ]),
            ],
          },
          {
            variants: [
              variant('m-0', ['cancelled']),
              variant('m-1', ['success']),
            ],
          },
        ],
      }).map(({ jobId, stepId }) => `${jobId}/${stepId}`),
    ).toEqual([
      'build/success',
      'build/failure',
      'build/paused',
      'build/skipped',
      'm-0/cancelled',
      'm-1/success',
    ]);
  });
});
