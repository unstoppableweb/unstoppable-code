// ---------------------------------------------------------------------------
// Cloud run checkpoints, step logs and artifacts in object storage (CAN-6170,
// plan CP-20).
//
// Bytes go to the private object bucket, the one chat attachments use
// (`uploads/private-object-storage.ts`), under
// `web-core-runs/<delegation>/<lease epoch>/<kind>/<id>`. Only the reference
// is recorded: a `web_core_execution_artifacts` or
// `web_core_execution_checkpoints` row through the lease fence (CAN-6162),
// under the run's retention, and an event in the run's log that names it.
// Nothing is stored that carries a known secret value of the run
// (`cloud-run-redaction.ts`). If the record is refused, the object is
// deleted again, so a superseded incarnation leaves nothing behind.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import {
  deletePrivateObject,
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
  recordWebCoreExecutionArtifact,
  recordWebCoreExecutionCheckpoint,
  type WebCoreExecutionEventInput,
  type WebCoreLeaseFence,
  type WebCoreObjectReference,
} from './run-records';

/** The largest single object a run stores, as the run records' JSON allows. */
export const CLOUD_RUN_OBJECT_MAX_BYTES = 64 * 1024 * 1024;

/** Where run objects live; the private bucket outside tests. */
export interface CloudRunObjectStore {
  put(objectKey: string, bytes: Uint8Array, contentType: string): Promise<void>;
  delete(objectKey: string): Promise<void>;
}

export const WEB_CORE_CLOUD_RUN_OBJECTS: CloudRunObjectStore = {
  put: async (filePath, bytes, contentType) => {
    await writePrivateObject({ filePath, bytes, contentType });
  },
  delete: (objectKey) => deletePrivateObject(objectKey),
};

/** Where object references and their events are recorded; the run records by default. */
export interface CloudRunObjectRecords {
  recordArtifact(
    fence: WebCoreLeaseFence,
    artifact: WebCoreObjectReference & {
      readonly kind: string;
      readonly jobId?: string | null;
      readonly stepId?: string | null;
      readonly name?: string | null;
      readonly contentType: string;
    },
  ): Promise<{ readonly artifactId: string }>;
  recordCheckpoint(
    fence: WebCoreLeaseFence,
    checkpoint: WebCoreObjectReference & {
      readonly eventSequence: bigint;
      readonly reason: string;
    },
  ): Promise<{ readonly checkpointId: string }>;
  appendEvents(
    fence: WebCoreLeaseFence,
    sourceRuntime: string,
    events: readonly WebCoreExecutionEventInput[],
  ): Promise<unknown>;
}

export const WEB_CORE_CLOUD_RUN_OBJECT_RECORDS: CloudRunObjectRecords = {
  recordArtifact: (fence, artifact) =>
    recordWebCoreExecutionArtifact(fence, artifact),
  recordCheckpoint: (fence, checkpoint) =>
    recordWebCoreExecutionCheckpoint(fence, checkpoint),
  appendEvents: appendWebCoreExecutionEvents,
};

export interface CloudRunStorageDeps {
  readonly guard: CloudRunRedactionGuard;
  readonly objects?: CloudRunObjectStore;
  readonly records?: CloudRunObjectRecords;
  readonly now?: () => Date;
}

/** Artifact kinds the web core stores for a run. */
export const CLOUD_RUN_ARTIFACT_KINDS = [
  'step_log',
  'report',
  'report_json',
  'output',
  // An agent step's transcript (CAN-6421).
  'transcript',
] as const;
export type CloudRunArtifactKind = (typeof CLOUD_RUN_ARTIFACT_KINDS)[number];

const SEGMENT = /^[A-Za-z0-9._-]{1,128}$/;

function objectKeyOf(
  fence: WebCoreLeaseFence,
  kind: string,
  id: string,
): string {
  return `web-core-runs/${fence.delegationId}/${String(fence.leaseEpoch)}/${kind}/${id}`;
}

function sha256(bytes: Uint8Array): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

/**
 * A record write that certainly did not commit: the run records refused it
 * inside the transaction (the lease fence, or the record's own checks).
 */
function recordRefused(error: unknown): boolean {
  return (
    error instanceof WebCoreStaleLeaseEpochError ||
    error instanceof WebCoreRunRecordError
  );
}

/**
 * Writes the bytes, then records them; deletes the object again when the
 * record is refused. Refuses bytes that carry a known secret value.
 */
async function storeObject<T>(
  fence: WebCoreLeaseFence,
  kind: string,
  bytes: Uint8Array,
  contentType: string,
  /** What is recorded beside the object: its name, step, reason. */
  metadata: Readonly<Record<string, string | null | undefined>>,
  deps: CloudRunStorageDeps,
  record: (reference: WebCoreObjectReference) => Promise<T>,
): Promise<T> {
  if (!SEGMENT.test(kind)) throw new RangeError('Invalid run object kind.');
  if (bytes.byteLength > CLOUD_RUN_OBJECT_MAX_BYTES)
    throw new RangeError('The run object is too large to store.');
  // Nothing of it is stored if any part carries a secret: bytes or metadata.
  if (
    deps.guard.bytesCarrySecret(bytes) ||
    deps.guard.carriesSecret({ ...metadata, contentType })
  )
    throw new CloudRunRedactionError(kind);
  const objects = deps.objects ?? WEB_CORE_CLOUD_RUN_OBJECTS;
  const objectKey = objectKeyOf(fence, kind, randomUUID());
  await objects.put(objectKey, bytes, contentType);
  try {
    return await record({
      objectKey,
      byteSize: BigInt(bytes.byteLength),
      sha256: sha256(bytes),
    });
  } catch (error) {
    // Only a record known not to have committed gives its object back. When
    // the outcome is unknown, as when the commit's answer was lost, the
    // object stays for the run's retention sweep (CP-53) rather than leave a
    // committed row naming nothing.
    if (recordRefused(error))
      await objects.delete(objectKey).catch(() => undefined);
    throw error;
  }
}

export interface CloudRunArtifactInput {
  readonly kind: CloudRunArtifactKind;
  readonly jobId?: string | null;
  readonly stepId?: string | null;
  readonly name?: string | null;
  readonly contentType: string;
  readonly bytes: Uint8Array;
}

/**
 * Stores an artifact of the run without an event of its own: the step log
 * chunks the events ingest writes, whose output events name them.
 */
export async function storeCloudRunObject(
  fence: WebCoreLeaseFence,
  artifact: CloudRunArtifactInput,
  deps: CloudRunStorageDeps,
): Promise<{ readonly artifactId: string }> {
  const records = deps.records ?? WEB_CORE_CLOUD_RUN_OBJECT_RECORDS;
  return storeObject(
    fence,
    artifact.kind,
    artifact.bytes,
    artifact.contentType,
    { name: artifact.name, jobId: artifact.jobId, stepId: artifact.stepId },
    deps,
    (reference) =>
      records.recordArtifact(fence, {
        ...reference,
        kind: artifact.kind,
        jobId: artifact.jobId ?? null,
        stepId: artifact.stepId ?? null,
        name: artifact.name ?? null,
        contentType: artifact.contentType,
      }),
  );
}

/** Stores an artifact of the run and records an `artifact` event naming it. */
export async function storeCloudRunArtifact(
  fence: WebCoreLeaseFence,
  sourceRuntime: string,
  artifact: CloudRunArtifactInput,
  deps: CloudRunStorageDeps,
): Promise<{ readonly artifactId: string }> {
  const records = deps.records ?? WEB_CORE_CLOUD_RUN_OBJECT_RECORDS;
  const stored = await storeCloudRunObject(fence, artifact, deps);
  await records.appendEvents(fence, sourceRuntime, [
    {
      sourceEventId: `artifact:${stored.artifactId}`,
      type: 'artifact',
      jobId: artifact.jobId ?? null,
      stepId: artifact.stepId ?? null,
      payload: {
        artifactId: stored.artifactId,
        kind: artifact.kind,
        name: artifact.name ?? null,
        contentType: artifact.contentType,
        byteSize: artifact.bytes.byteLength,
      },
      occurredAt: (deps.now ?? ((): Date => new Date()))(),
    },
  ]);
  return stored;
}

/**
 * Stores a checkpoint of the run, which a resume starts after
 * `eventSequence`, and records a `checkpoint` event naming it.
 */
export async function storeCloudRunCheckpoint(
  fence: WebCoreLeaseFence,
  sourceRuntime: string,
  checkpoint: {
    readonly eventSequence: bigint;
    readonly reason: string;
    readonly bytes: Uint8Array;
  },
  deps: CloudRunStorageDeps,
): Promise<{ readonly checkpointId: string }> {
  const records = deps.records ?? WEB_CORE_CLOUD_RUN_OBJECT_RECORDS;
  const stored = await storeObject(
    fence,
    'checkpoint',
    checkpoint.bytes,
    'application/octet-stream',
    { reason: checkpoint.reason },
    deps,
    (reference) =>
      records.recordCheckpoint(fence, {
        ...reference,
        eventSequence: checkpoint.eventSequence,
        reason: checkpoint.reason,
      }),
  );
  await records.appendEvents(fence, sourceRuntime, [
    {
      sourceEventId: `checkpoint:${stored.checkpointId}`,
      type: 'checkpoint',
      payload: {
        checkpointId: stored.checkpointId,
        reason: checkpoint.reason,
        eventSequence: checkpoint.eventSequence.toString(),
        byteSize: checkpoint.bytes.byteLength,
      },
      occurredAt: (deps.now ?? ((): Date => new Date()))(),
    },
  ]);
  return stored;
}
