// ---------------------------------------------------------------------------
// A cloud pipeline's data between runs (CAN-6317, plan CP-35).
//
// A runner's data root is lost with its sandbox. What a pipeline keeps from
// one run to the next (its `canopy.pipeline_data_dir` state, installed
// assets, and the workspace a global run works in, where `memory`,
// `memory-read`, `memory-write` and `comms-setup` keep their files) lives in
// object storage, one archive per run owner and pipeline:
//
// - Restore: before a new incarnation starts the run, the web core sends the
//   saved archive to the runner (`worker.pipeline.data.import`) in chunks
//   that fit the relay. A pipeline with nothing saved starts empty.
// - Save: after a checkpoint and when the run ends, the web core reads the
//   archive back (`worker.pipeline.data.export`), refuses it if it carries a
//   known secret value of the run, stores it in the private bucket under
//   `web-core-pipeline-data/<owner>/<pipeline>/<id>`, records it through the
//   run's lease fence in place of the last save, deletes the object that
//   save named, and records a `pipeline_data` event in the run's log. A
//   superseded incarnation's save is refused and its object deleted.
//
// Two runs of one pipeline at once each restore the same save, and the last
// save wins, as two desktop runs share a pipeline's data folder. A project
// workflow's data is its project's (CAN-6672): two projects whose workflows
// share a file name keep their own, and a project's folder and worktree runs
// share one.
// `local_state` never reaches a cloud run: preflight and the runner refuse
// a definition that lists it (parity R8).
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  WORKER_PIPELINE_DATA_ARCHIVE_MAX_BYTES,
  WORKER_PIPELINE_DATA_CHUNK_MAX_BYTES,
  type WorkerPipelineDataExportParams,
  type WorkerPipelineDataExportResult,
  type WorkerPipelineDataImportParams,
  type WorkerPipelineDataImportResult,
  type WorkerPipelineExecution,
} from '@canopy/protocol/canopy-core';
import {
  deletePrivateObject,
  readPrivateObject,
  writePrivateObject,
} from '@/lib/uploads/private-object-storage';
import {
  CloudRunRedactionError,
  type CloudRunRedactionGuard,
} from './cloud-run-redaction';
import {
  WebCoreRunRecordError,
  WebCoreStaleLeaseEpochError,
  appendWebCoreExecutionEvents,
  getWebCorePipelineData,
  recordWebCorePipelineData,
  webCorePipelineDataDefinitionIdOf,
  type WebCoreExecutionEventInput,
  type WebCoreLeaseFence,
  type WebCoreObjectReference,
  type WebCoreOperationView,
  type WebCorePipelineDataKey,
  type WebCorePipelineDataRecord,
} from './run-records';

/** The calls a save or restore makes on the run's runner. */
export interface CloudRunPipelineDataRunner {
  /** The delegation and lease epoch the runner serves. */
  readonly fence: WebCoreLeaseFence;
  importPipelineData(
    params: WorkerPipelineDataImportParams,
    idempotencyKey: string,
  ): Promise<WorkerPipelineDataImportResult>;
  exportPipelineData(
    params: WorkerPipelineDataExportParams,
    idempotencyKey: string,
  ): Promise<WorkerPipelineDataExportResult>;
  checkpoint(
    executionId: string,
    drainMs: number,
    idempotencyKey: string,
  ): Promise<{ execution: WorkerPipelineExecution }>;
}

/**
 * Which pipeline's data a run keeps: its key in storage, and the run owner
 * and pipeline id the runner keys it by, which the run's start names.
 */
export interface CloudRunPipelineData {
  readonly key: WebCorePipelineDataKey;
  readonly owner: string;
  readonly pipelineId: string;
}

const StartIdentitySchema = z.object({
  definitionId: z.string().min(1).max(512),
  source: z.string().min(1).max(16),
  owner: z.string().min(1).max(64),
});

/**
 * The pipeline data a cloud run keeps, from its recorded start; null for an
 * operation that is not a recorded cloud run. Its worker start must name
 * `owner` and `pipelineId` as they are here.
 */
export function cloudRunPipelineDataOf(
  operation: WebCoreOperationView,
): CloudRunPipelineData | null {
  const start = StartIdentitySchema.safeParse(operation.startParams);
  if (!start.success) return null;
  // The same identity the record's save guard derives.
  const pipeline = webCorePipelineDataDefinitionIdOf(operation.startParams);
  if (pipeline === null) return null;
  return {
    key: {
      ownerKind: operation.record.owner.kind,
      ownerId: operation.record.owner.id,
      definitionSource: pipeline.source,
      definitionId: pipeline.definitionId,
    },
    owner: start.data.owner,
    pipelineId: start.data.definitionId,
  };
}

/** Where pipeline data archives live; the private bucket outside tests. */
export interface CloudRunPipelineDataObjects {
  put(objectKey: string, bytes: Uint8Array): Promise<void>;
  read(objectKey: string): Promise<Uint8Array>;
  delete(objectKey: string): Promise<void>;
}

export const WEB_CORE_PIPELINE_DATA_OBJECTS: CloudRunPipelineDataObjects = {
  put: async (filePath, bytes) => {
    await writePrivateObject({
      filePath,
      bytes,
      contentType: 'application/octet-stream',
    });
  },
  read: readPrivateObject,
  delete: (objectKey) => deletePrivateObject(objectKey),
};

/** Where saves are recorded; the run records by default. */
export interface CloudRunPipelineDataRecords {
  get(key: WebCorePipelineDataKey): Promise<WebCorePipelineDataRecord | null>;
  record(
    fence: WebCoreLeaseFence,
    key: WebCorePipelineDataKey,
    saved: WebCoreObjectReference & { readonly reason: string },
  ): Promise<{ readonly generation: number; readonly replaced: string | null }>;
  appendEvents(
    fence: WebCoreLeaseFence,
    sourceRuntime: string,
    events: readonly WebCoreExecutionEventInput[],
  ): Promise<unknown>;
}

export const WEB_CORE_PIPELINE_DATA_RECORDS: CloudRunPipelineDataRecords = {
  get: getWebCorePipelineData,
  record: (fence, key, saved) => recordWebCorePipelineData(fence, key, saved),
  appendEvents: appendWebCoreExecutionEvents,
};

export interface CloudRunPipelineDataDeps {
  readonly objects?: CloudRunPipelineDataObjects;
  readonly records?: CloudRunPipelineDataRecords;
  readonly now?: () => Date;
}

/** How often a restore follows a save that replaced its object meanwhile. */
const RESTORE_READ_ATTEMPTS = 3;

/** Why a run's pipeline data is saved. */
export type CloudRunPipelineDataSaveReason = 'checkpoint' | 'run_end';

/** A saved archive that is not what its record names. */
export class CloudRunPipelineDataCorruptError extends Error {
  readonly name = 'CloudRunPipelineDataCorruptError';
  constructor() {
    super("The saved workflow data does not match its record's digest.");
  }
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function hashedSegment(...parts: readonly string[]): string {
  return createHash('sha256').update(parts.join('\u0000')).digest('hex');
}

function objectKeyOf(key: WebCorePipelineDataKey): string {
  return [
    'web-core-pipeline-data',
    hashedSegment(key.ownerKind, key.ownerId),
    hashedSegment(key.definitionSource, key.definitionId),
    randomUUID(),
  ].join('/');
}

/** A record write the run records refused inside its transaction. */
function recordRefused(error: unknown): boolean {
  return (
    error instanceof WebCoreStaleLeaseEpochError ||
    error instanceof WebCoreRunRecordError
  );
}

/**
 * Restores the pipeline's saved data on the runner, before the run starts
 * on this incarnation. Answers whether there was anything to restore.
 */
export async function restoreCloudRunPipelineData(
  runner: CloudRunPipelineDataRunner,
  data: CloudRunPipelineData,
  deps: CloudRunPipelineDataDeps = {},
): Promise<
  | { readonly restored: false }
  | {
      readonly restored: true;
      readonly generation: number;
      readonly byteSize: number;
    }
> {
  const records = deps.records ?? WEB_CORE_PIPELINE_DATA_RECORDS;
  const objects = deps.objects ?? WEB_CORE_PIPELINE_DATA_OBJECTS;
  let saved = await records.get(data.key);
  if (saved === null) return { restored: false };
  let bytes: Uint8Array;
  // A save that lands meanwhile deletes the object it replaces: read the
  // record again and follow it to the newer object.
  for (let attempt = 1; ; attempt += 1) {
    try {
      bytes = await objects.read(saved.objectKey);
      break;
    } catch (error) {
      const current: WebCorePipelineDataRecord | null =
        attempt < RESTORE_READ_ATTEMPTS ? await records.get(data.key) : null;
      if (current === null || current.objectKey === saved.objectKey)
        throw error;
      saved = current;
    }
  }
  const sha256 = sha256Hex(bytes);
  if (
    `sha256:${sha256}` !== saved.sha256 ||
    BigInt(bytes.byteLength) !== saved.byteSize
  )
    throw new CloudRunPipelineDataCorruptError();
  const archive = { sha256, byteSize: bytes.byteLength };
  const requestId = randomUUID();
  let offset = 0;
  let complete = false;
  // An archive is never empty, so at least one chunk is sent.
  do {
    const end = Math.min(
      offset + WORKER_PIPELINE_DATA_CHUNK_MAX_BYTES,
      bytes.byteLength,
    );
    const result = await runner.importPipelineData(
      {
        requestId,
        owner: data.owner,
        pipelineId: data.pipelineId,
        archive,
        offset,
        chunk: Buffer.from(bytes.subarray(offset, end)).toString('base64'),
      },
      `${requestId}:${String(offset)}`,
    );
    offset = end;
    complete = result.complete;
    if (complete) break;
  } while (offset < bytes.byteLength);
  // Restored only once the runner unpacked it: a start before then fails.
  if (!complete)
    throw new RangeError(
      "The runner did not finish restoring the workflow's data.",
    );
  return {
    restored: true,
    generation: saved.generation,
    byteSize: bytes.byteLength,
  };
}

/** Reads the pipeline's data from the runner as one archive. */
async function exportArchive(
  runner: CloudRunPipelineDataRunner,
  data: CloudRunPipelineData,
): Promise<Buffer> {
  const requestId = randomUUID();
  const base = { requestId, owner: data.owner, pipelineId: data.pipelineId };
  let page = await runner.exportPipelineData(base, `${requestId}:0`);
  const { archive } = page;
  const chunks: Buffer[] = [];
  let received = 0;
  for (;;) {
    if (page.archive.sha256 !== archive.sha256 || page.offset !== received)
      throw new RangeError('The runner answered another part of its data.');
    const chunk = Buffer.from(page.chunk, 'base64');
    chunks.push(chunk);
    received += chunk.byteLength;
    if (received > WORKER_PIPELINE_DATA_ARCHIVE_MAX_BYTES)
      throw new RangeError("The workflow's data is over its limit.");
    if (page.complete) break;
    if (chunk.byteLength === 0)
      throw new RangeError('The runner sent an empty part of its data.');
    page = await runner.exportPipelineData(
      { ...base, snapshot: { sha256: archive.sha256, offset: received } },
      `${requestId}:${String(received)}`,
    );
  }
  const bytes = Buffer.concat(chunks, received);
  if (
    bytes.byteLength !== archive.byteSize ||
    sha256Hex(bytes) !== archive.sha256
  )
    throw new RangeError("The runner's data does not match its digest.");
  return bytes;
}

/**
 * Saves the pipeline's data from the runner, after a checkpoint or when the
 * run ends, in place of what was saved before. Refuses data that carries a
 * known secret value of the run (`CloudRunRedactionError`); the last save
 * then stays.
 */
export async function saveCloudRunPipelineData(
  runner: CloudRunPipelineDataRunner,
  data: CloudRunPipelineData,
  options: {
    /** The runner incarnation the data comes from: its credential id. */
    readonly sourceRuntime: string;
    readonly reason: CloudRunPipelineDataSaveReason;
    /** The run's known secret values: data carrying one is not stored. */
    readonly guard: CloudRunRedactionGuard;
  },
  deps: CloudRunPipelineDataDeps = {},
): Promise<{ readonly generation: number; readonly byteSize: number }> {
  const records = deps.records ?? WEB_CORE_PIPELINE_DATA_RECORDS;
  const objects = deps.objects ?? WEB_CORE_PIPELINE_DATA_OBJECTS;
  const { fence } = runner;
  const bytes = await exportArchive(runner, data);
  if (options.guard.bytesCarrySecret(bytes))
    throw new CloudRunRedactionError('workflow data');
  const objectKey = objectKeyOf(data.key);
  await objects.put(objectKey, bytes);
  let recorded: {
    readonly generation: number;
    readonly replaced: string | null;
  };
  try {
    recorded = await records.record(fence, data.key, {
      objectKey,
      byteSize: BigInt(bytes.byteLength),
      sha256: `sha256:${sha256Hex(bytes)}`,
      reason: options.reason,
    });
  } catch (error) {
    // Only a record known not to have committed gives its object back; an
    // unknown outcome leaves it rather than a committed row naming nothing.
    if (recordRefused(error))
      await objects.delete(objectKey).catch(() => undefined);
    throw error;
  }
  if (recorded.replaced !== null)
    await objects.delete(recorded.replaced).catch(() => undefined);
  await records.appendEvents(fence, options.sourceRuntime, [
    {
      sourceEventId: `pipeline-data:${objectKey}`,
      type: 'pipeline_data',
      payload: {
        reason: options.reason,
        generation: recorded.generation,
        byteSize: bytes.byteLength,
      },
      occurredAt: (deps.now ?? ((): Date => new Date()))(),
    },
  ]);
  return { generation: recorded.generation, byteSize: bytes.byteLength };
}

/**
 * Checkpoints one run (CAN-6199) and then saves its pipeline's data, so the
 * next incarnation restores what the run had written when it paused.
 */
export async function checkpointCloudRunWithData(
  runner: CloudRunPipelineDataRunner,
  data: CloudRunPipelineData,
  checkpoint: {
    readonly executionId: string;
    readonly drainMs: number;
    readonly idempotencyKey: string;
  },
  options: {
    readonly sourceRuntime: string;
    readonly guard: CloudRunRedactionGuard;
  },
  deps: CloudRunPipelineDataDeps = {},
): Promise<{
  readonly execution: WorkerPipelineExecution;
  readonly saved: { readonly generation: number; readonly byteSize: number };
}> {
  const { execution } = await runner.checkpoint(
    checkpoint.executionId,
    checkpoint.drainMs,
    checkpoint.idempotencyKey,
  );
  const saved = await saveCloudRunPipelineData(
    runner,
    data,
    { ...options, reason: 'checkpoint' },
    deps,
  );
  return { execution, saved };
}
