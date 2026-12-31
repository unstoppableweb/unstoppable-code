import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import {
  WORKER_PIPELINE_TRANSCRIPT_MAX_BYTES,
  type WorkerPipelineStepDetail,
  type WorkerPipelineExecutionTranscriptExportParams,
  type WorkerPipelineExecutionTranscriptExportResult,
} from '@canopy/protocol/canopy-core';
import { CloudRunnerCallError } from './cloud-runner-binding';
import { CloudRunRedactionError } from './cloud-run-redaction';
import {
  storeCloudRunArtifact,
  type CloudRunArtifactKind,
  type CloudRunStorageDeps,
} from './cloud-run-storage';
import {
  findWebCoreExecutionArtifact,
  type WebCoreLeaseFence,
} from './run-records';

export interface CloudRunTranscriptRunner {
  readonly fence: WebCoreLeaseFence;
  exportTranscript(
    params: WorkerPipelineExecutionTranscriptExportParams,
    idempotencyKey: string,
  ): Promise<WorkerPipelineExecutionTranscriptExportResult>;
}

export interface CloudRunTranscriptStep {
  readonly jobId: string;
  readonly stepId: string;
}

export type CloudRunTranscriptOutcome = CloudRunTranscriptStep & {
  readonly outcome: 'stored' | 'unchanged' | 'none' | 'refused';
  readonly artifactId?: string;
};

export interface CloudRunTranscriptDeps extends CloudRunStorageDeps {
  readonly storedDigest?: (
    executionId: string,
    step: CloudRunTranscriptStep,
  ) => Promise<string | null>;
}

export const CLOUD_RUN_TRANSCRIPT_KIND: CloudRunArtifactKind = 'transcript';

const storedDigestOf = async (
  executionId: string,
  step: CloudRunTranscriptStep,
): Promise<string | null> =>
  (
    await findWebCoreExecutionArtifact({
      operationId: executionId,
      kind: CLOUD_RUN_TRANSCRIPT_KIND,
      jobId: step.jobId,
      stepId: step.stepId,
    })
  )?.sha256 ?? null;

const UNRECORDED: ReadonlySet<WorkerPipelineStepDetail['status']> = new Set([
  'pending',
  'waiting_for_capacity',
  'running',
]);

export function cloudRunTranscriptSteps(detail: {
  readonly jobs: readonly {
    readonly variants: readonly {
      readonly jobId: string;
      readonly steps: readonly Pick<
        WorkerPipelineStepDetail,
        'stepId' | 'status'
      >[];
    }[];
  }[];
}): CloudRunTranscriptStep[] {
  return detail.jobs.flatMap((job) =>
    job.variants.flatMap((variant) =>
      variant.steps
        .filter((step) => !UNRECORDED.has(step.status))
        .map((step) => ({ jobId: variant.jobId, stepId: step.stepId })),
    ),
  );
}

function codeOf(error: unknown): string | undefined {
  return error instanceof CloudRunnerCallError ? error.payload.code : undefined;
}

async function readTranscript(
  runner: CloudRunTranscriptRunner,
  executionId: string,
  step: CloudRunTranscriptStep,
): Promise<Buffer> {
  const requestId = randomUUID();
  const base = { requestId, executionId, ...step };
  let page = await runner.exportTranscript(base, `${requestId}:0`);
  const { transcript } = page;
  const chunks: Buffer[] = [];
  let received = 0;
  for (;;) {
    if (
      page.transcript.sha256 !== transcript.sha256 ||
      page.offset !== received
    )
      throw new RangeError('The runner answered another part of a transcript.');
    const chunk = Buffer.from(page.chunk, 'base64');
    chunks.push(chunk);
    received += chunk.byteLength;
    if (received > WORKER_PIPELINE_TRANSCRIPT_MAX_BYTES)
      throw new RangeError("A step's transcript is over its limit.");
    if (page.complete) break;
    if (chunk.byteLength === 0)
      throw new RangeError('The runner sent an empty part of a transcript.');
    page = await runner.exportTranscript(
      { ...base, snapshot: { sha256: transcript.sha256, offset: received } },
      `${requestId}:${String(received)}`,
    );
  }
  const bytes = Buffer.concat(chunks, received);
  if (
    bytes.byteLength !== transcript.byteSize ||
    createHash('sha256').update(bytes).digest('hex') !== transcript.sha256
  )
    throw new RangeError("A step's transcript does not match its digest.");
  return bytes;
}

async function readOrRefusal(
  runner: CloudRunTranscriptRunner,
  executionId: string,
  step: CloudRunTranscriptStep,
): Promise<Buffer | 'none' | 'refused'> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await readTranscript(runner, executionId, step);
    } catch (error) {
      const code = codeOf(error);
      if (code === 'worker.pipeline.transcriptSnapshotGone' && attempt === 0)
        continue;
      if (code === 'worker.pipeline.transcriptNotFound') return 'none';
      if (code === 'worker.pipeline.transcriptRefused') return 'refused';
      throw error;
    }
  }
}

export async function saveCloudRunTranscripts(
  runner: CloudRunTranscriptRunner,
  executionId: string,
  steps: readonly CloudRunTranscriptStep[],
  options: {
    readonly sourceRuntime: string;
  },
  deps: CloudRunTranscriptDeps,
): Promise<CloudRunTranscriptOutcome[]> {
  const storedDigest = deps.storedDigest ?? storedDigestOf;
  const outcomes: CloudRunTranscriptOutcome[] = [];
  for (const step of steps) {
    const read = await readOrRefusal(runner, executionId, step);
    if (read === 'none' || read === 'refused') {
      outcomes.push({ ...step, outcome: read });
      continue;
    }
    const bytes = read;
    const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    if ((await storedDigest(executionId, step)) === digest) {
      outcomes.push({ ...step, outcome: 'unchanged' });
      continue;
    }
    try {
      const { artifactId } = await storeCloudRunArtifact(
        runner.fence,
        options.sourceRuntime,
        {
          kind: CLOUD_RUN_TRANSCRIPT_KIND,
          jobId: step.jobId,
          stepId: step.stepId,
          name: 'transcript.jsonl',
          contentType: 'application/x-ndjson',
          bytes,
        },
        deps,
      );
      outcomes.push({ ...step, outcome: 'stored', artifactId });
    } catch (error) {
      if (!(error instanceof CloudRunRedactionError)) throw error;
      outcomes.push({ ...step, outcome: 'refused' });
    }
  }
  return outcomes;
}
