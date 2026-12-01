// ---------------------------------------------------------------------------
// Agent step transcripts of a cloud run (CAN-6421, plan CP-24).
//
// A Claude Code or Codex step records its transcript as a JSONL file in the
// run's execution directory, on the runner. Its events carry the same lines
// as output, but output is budgeted (cut past an item's limit and dropped
// past the stream's), and the file goes with the sandbox. So, after a
// checkpoint and when the run ends, the web core reads the transcript of
// each agent step that ended or paused back
// (`worker.pipeline.execution.transcript.export`) in chunks that fit the
// relay and stores it as the step's `transcript` run artifact (`storeCloudRunArtifact`): in the private bucket, recorded
// through the run's lease fence, with an `artifact` event in the run's log.
//
// - A transcript already stored with the same digest is not stored again,
//   so a save after each checkpoint and one at the end keep one copy.
// - A transcript that carries a known secret value of the run is not
//   stored (`cloud-run-redaction.ts`); the step's output events, which the
//   events ingest redacts line by line, stay its record.
// - A step that recorded none, such as a shell step or one skipped before it
//   ran, has none: the runner answers `transcriptNotFound` and nothing is
//   stored.
//
// The run supervisor (CP-19) calls `saveCloudRunTranscripts` beside the
// pipeline data save (`cloud-run-pipeline-data.ts`).
// ---------------------------------------------------------------------------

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

/** What a transcript save asks of the runner's client. */
export interface CloudRunTranscriptRunner {
  /** The run's lease fence: the incarnation the transcripts come from. */
  readonly fence: WebCoreLeaseFence;
  exportTranscript(
    params: WorkerPipelineExecutionTranscriptExportParams,
    idempotencyKey: string,
  ): Promise<WorkerPipelineExecutionTranscriptExportResult>;
}

/** One step a transcript is read for: its physical job and its id. */
export interface CloudRunTranscriptStep {
  readonly jobId: string;
  readonly stepId: string;
}

export type CloudRunTranscriptOutcome = CloudRunTranscriptStep & {
  /**
   * `stored`: kept as a new artifact. `unchanged`: the artifact stored last
   * has its digest. `none`: the step recorded no transcript. `refused`: it
   * carries a known secret value, or the runner would not read it.
   */
  readonly outcome: 'stored' | 'unchanged' | 'none' | 'refused';
  /** The artifact the step's transcript is kept as, when it is. */
  readonly artifactId?: string;
};

/** Where a transcript save finds what the run stored before. */
export interface CloudRunTranscriptDeps extends CloudRunStorageDeps {
  /** The digest (`sha256:<hex>`) of the transcript stored last for the step, or null. */
  readonly storedDigest?: (
    executionId: string,
    step: CloudRunTranscriptStep,
  ) => Promise<string | null>;
}

/** The artifact kind a step's transcript is stored as. */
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

/** Step statuses whose transcript the step runner has not recorded yet. */
const UNRECORDED: ReadonlySet<WorkerPipelineStepDetail['status']> = new Set([
  'pending',
  'waiting_for_capacity',
  'running',
]);

/**
 * The steps of a run's detail that ended or paused, which may hold a
 * transcript. Every one is listed, not only those the detail marks as agent
 * steps: the detail projects agent metadata only for some (a default-model
 * `agent-prompt` or a `planner` step can show none), and the runner, which
 * holds each step's record, answers `transcriptNotFound` for a step that
 * recorded no transcript.
 */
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

/** Reads one step's transcript from the runner, every chunk in order. */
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

/**
 * The step's transcript, or why there is none: it recorded none, or the
 * runner would not read it. A transcript that changed while it was read is
 * read once more.
 */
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

/**
 * Keeps each step's transcript from the runner as its `transcript` run
 * artifact, after a checkpoint or when the run ends.
 */
export async function saveCloudRunTranscripts(
  runner: CloudRunTranscriptRunner,
  executionId: string,
  steps: readonly CloudRunTranscriptStep[],
  options: {
    /** The runner incarnation the transcripts come from: its credential id. */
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
