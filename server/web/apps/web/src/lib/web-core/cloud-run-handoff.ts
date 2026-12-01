// ---------------------------------------------------------------------------
// Moving a cloud run between runner incarnations (CAN-6619 part 4, plan
// CP-19; the runner side is CAN-6376, CP-74).
//
// A runner's data root is lost with its sandbox, so a run that outlives its
// incarnation (a rollover, a pause that released its sandbox, a host lost
// after a checkpoint) moves with its handoff: its whole execution directory
// and the agent sessions its steps recorded, as one archive.
//
// - Export: after the run is checkpointed (or paused), the web core reads
//   the archive from the runner in chunks of at most 3 MiB
//   (`worker.pipeline.execution.handoff.export`): the first call packs a
//   snapshot, later calls continue it by its SHA-256 at their offset. A
//   snapshot the runner dropped is read again from the start, once. The
//   whole archive must match the digest and size the runner named.
// - Store: the archive is stored unread as the run's checkpoint
//   (`storeCloudRunCheckpoint`), through the incarnation's lease fence and
//   the run's redaction guard.
// - Import: on the next incarnation the newest checkpoint is read back and
//   sent in order from offset 0 (`worker.pipeline.execution.handoff.import`);
//   the runner restores the run once the last chunk's digest matches.
//
// Every call is keyed by the step and the offset, so a resend after a lost
// answer joins the first.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash } from 'node:crypto';
import {
  WORKER_PIPELINE_DATA_CHUNK_MAX_BYTES,
  WORKER_PIPELINE_HANDOFF_ARCHIVE_MAX_BYTES,
  WorkerPipelineExecutionHandoffExportResultSchema,
  WorkerPipelineExecutionHandoffImportResultSchema,
  type WorkerPipelineExecutionHandoffExportParams,
  type WorkerPipelineExecutionHandoffImportParams,
} from '@canopy/protocol/canopy-core';
import { CloudRunnerCallError } from './cloud-runner-binding';
import type { CloudRunnerClient } from './cloud-runner-client';

/** What the handoff calls on a runner. */
export interface CloudRunHandoffRunner {
  exportHandoff(
    params: WorkerPipelineExecutionHandoffExportParams,
  ): Promise<unknown>;
  importHandoff(
    params: WorkerPipelineExecutionHandoffImportParams,
  ): Promise<unknown>;
}

/** The handoff calls over a relay client, keyed by their request ids. */
export function cloudRunHandoffRunner(
  client: CloudRunnerClient,
): CloudRunHandoffRunner {
  return {
    exportHandoff: async (params) =>
      (await client.bound()).instruction(
        'worker.pipeline.execution.handoff.export',
        params,
        params.requestId,
      ),
    importHandoff: async (params) =>
      (await client.bound()).instruction(
        'worker.pipeline.execution.handoff.import',
        params,
        params.requestId,
      ),
  };
}

export class CloudRunHandoffError extends Error {
  readonly name = 'CloudRunHandoffError';
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function snapshotGone(error: unknown): boolean {
  return (
    error instanceof CloudRunnerCallError &&
    error.payload.code === 'worker.pipeline.handoffSnapshotGone'
  );
}

/** Reads one run's handoff archive from its runner. */
export async function exportCloudRunHandoff(
  runner: CloudRunHandoffRunner,
  input: { readonly executionId: string; readonly requestKey: string },
): Promise<Uint8Array> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await exportOnce(runner, input, attempt);
    } catch (error) {
      if (attempt === 0 && snapshotGone(error)) continue;
      throw error;
    }
  }
  throw new CloudRunHandoffError('The runner dropped the handoff snapshot.');
}

async function exportOnce(
  runner: CloudRunHandoffRunner,
  input: { readonly executionId: string; readonly requestKey: string },
  attempt: number,
): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  let snapshot: { sha256: string; byteSize: number } | null = null;
  let offset = 0;
  for (;;) {
    const result = WorkerPipelineExecutionHandoffExportResultSchema.parse(
      await runner.exportHandoff({
        requestId: `${input.requestKey}:export:${attempt}:${offset}`,
        executionId: input.executionId,
        ...(snapshot === null
          ? {}
          : { snapshot: { sha256: snapshot.sha256, offset } }),
      }),
    );
    if (snapshot === null) snapshot = result.archive;
    if (result.archive.sha256 !== snapshot.sha256 || result.offset !== offset)
      throw new CloudRunHandoffError('The runner answered another snapshot.');
    const chunk = Buffer.from(result.chunk, 'base64');
    if (chunk.byteLength > WORKER_PIPELINE_DATA_CHUNK_MAX_BYTES)
      throw new CloudRunHandoffError('A handoff chunk is over its limit.');
    chunks.push(chunk);
    offset += chunk.byteLength;
    if (offset > WORKER_PIPELINE_HANDOFF_ARCHIVE_MAX_BYTES)
      throw new CloudRunHandoffError('The handoff is over its limit.');
    if (result.complete) break;
    if (chunk.byteLength === 0)
      throw new CloudRunHandoffError('The runner sent an empty chunk.');
  }
  const bytes = Buffer.concat(chunks);
  if (
    snapshot === null ||
    bytes.byteLength !== snapshot.byteSize ||
    sha256Hex(bytes) !== snapshot.sha256
  )
    throw new CloudRunHandoffError('The handoff does not match its digest.');
  return bytes;
}

/** Sends one run's stored handoff archive to its runner, in order. */
export async function importCloudRunHandoff(
  runner: CloudRunHandoffRunner,
  input: {
    readonly executionId: string;
    readonly requestKey: string;
    readonly bytes: Uint8Array;
  },
): Promise<void> {
  const archive = {
    sha256: sha256Hex(input.bytes),
    byteSize: input.bytes.byteLength,
  };
  let offset = 0;
  do {
    const chunk = input.bytes.subarray(
      offset,
      offset + WORKER_PIPELINE_DATA_CHUNK_MAX_BYTES,
    );
    const result = WorkerPipelineExecutionHandoffImportResultSchema.parse(
      await runner.importHandoff({
        requestId: `${input.requestKey}:import:${offset}`,
        executionId: input.executionId,
        archive,
        offset,
        chunk: Buffer.from(chunk).toString('base64'),
      }),
    );
    offset += chunk.byteLength;
    if (offset >= archive.byteSize) {
      if (!result.complete)
        throw new CloudRunHandoffError('The runner did not restore the run.');
      return;
    }
  } while (offset < archive.byteSize);
}
