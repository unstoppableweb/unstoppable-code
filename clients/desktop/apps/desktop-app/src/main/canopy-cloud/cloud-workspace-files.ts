import { createHash } from 'node:crypto';
import {
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  WORKER_ARTIFACT_INSTRUCTION_DEFINITIONS,
  WorkerArtifactSchema,
  WorkerArtifactUploadOpenResultSchema,
  WorkerArtifactUploadWriteResultSchema,
  composeCanopyInstructionRegistries,
  type CanopyErrorPayload,
  type WorkerArtifactUploadCommitParams,
  type WorkerArtifactUploadOpenParams,
  type WorkerArtifactUploadWriteParams,
} from '@canopy/protocol/canopy-core';
import {
  CLOUD_ATTACHMENT_MAX_BYTES,
  isCloudAttachmentMediaType,
} from '@canopy/protocol/cloud-attachments';
import { createKeyedWriteHistory } from '@canopy/app-state/core-cowork/keyed-write-outcome';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyTransportError } from '@canopy/core-transport';
import type { CloudWorkspaceFileUploadResult } from '@canopy/desktop-shared/types';
import { z } from 'zod';
import { validateId } from '../lib/validation';
import {
  isUnconfirmedKeyedWrite,
  logUnreadableUploadAnswer,
  withLeasedWebCoreClient,
} from './cloud-chat-attachments';
import type { WebCoreBindingOptions } from './web-core-connection';

const UPLOAD_TIMEOUT_MS = 120_000;
const MAX_ACTIVE_UPLOADS = 3;
const MAX_IN_FLIGHT = 8;
const WORKSPACE_FILE_PREFIX = 'workspace-file:';

const uuid = z.uuid();

const requestSchema = z
  .strictObject({
    workspaceId: z.string().min(1).max(512),
    operationId: uuid,
    replaceFileId: uuid.optional(),
    expectedVersionId: uuid.optional(),
    name: z.string().min(1).max(1024),
    mimeType: z.string().min(1).max(256),
    bytes: z.instanceof(Uint8Array),
  })
  .refine(
    (request) =>
      (request.replaceFileId === undefined) ===
      (request.expectedVersionId === undefined),
  );

export interface WorkspaceFileInstructions {
  readonly open: (params: WorkerArtifactUploadOpenParams) => Promise<unknown>;
  readonly write: (params: WorkerArtifactUploadWriteParams) => Promise<unknown>;
  readonly commit: (
    params: WorkerArtifactUploadCommitParams,
  ) => Promise<unknown>;
}

export interface CloudWorkspaceFileUploadOptions {
  readonly isEnabled: () => boolean;
  readonly withWriter: <T>(
    write: (instructions: WorkspaceFileInstructions) => Promise<T>,
  ) => Promise<T>;
}

export const CLOUD_WORKSPACE_FILE_WRITER_DEFINITIONS = {
  queries: {},
  instructions: composeCanopyInstructionRegistries(
    CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
    WORKER_ARTIFACT_INSTRUCTION_DEFINITIONS,
  ),
};

export function createWebCoreWorkspaceFileWriter(
  binding: WebCoreBindingOptions,
  clientVersion: string,
): CloudWorkspaceFileUploadOptions['withWriter'] {
  return (write) =>
    withLeasedWebCoreClient(
      binding,
      {
        clientName: 'canopy-desktop-cloud-workspace-files',
        clientVersion,
        label: 'Desktop cloud workspace file upload',
        definitions: CLOUD_WORKSPACE_FILE_WRITER_DEFINITIONS,
        signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
      },
      (client) =>
        write({
          open: (params) =>
            client.instruction('worker.artifact.upload.open', params),
          write: (params) =>
            client.instruction('worker.artifact.upload.write', params),
          commit: (params) =>
            client.instruction('worker.artifact.upload.commit', params),
        }),
    );
}

const payloadOf = (error: unknown): CanopyErrorPayload | null =>
  error instanceof CanopyClientError || error instanceof CanopyTransportError
    ? error.payload
    : null;

function beforeDispatch(error: unknown): CloudWorkspaceFileUploadResult {
  const payload = payloadOf(error);
  if (payload?.kind === 'unauthenticated')
    return { ok: false, reason: 'unauthenticated' };
  if (payload?.kind === 'capability_unavailable')
    return { ok: false, reason: 'disabled' };
  return { ok: false, reason: 'offline' };
}

const REFUSALS: ReadonlySet<string> = new Set([
  'invalid_argument',
  'permission_denied',
  'not_found',
  'already_exists',
  'conflict',
  'failed_precondition',
  'resource_exhausted',
  'unauthenticated',
  'capability_unavailable',
]);

const TRANSIENT: ReadonlySet<string> = new Set([
  'unavailable',
  'deadline_exceeded',
  'cancelled',
]);

function isRefusedBeforeStore(payload: CanopyErrorPayload): boolean {
  return (
    payload.kind === 'capability_unavailable' ||
    payload.code === 'worker.artifact.upload.digestMismatch'
  );
}

function afterDispatch(
  error: unknown,
  committing: boolean,
): CloudWorkspaceFileUploadResult {
  if (isUnconfirmedKeyedWrite(error)) return { ok: false, reason: 'unknown' };
  const payload = payloadOf(error);
  if (payload === null) {
    logUnreadableUploadAnswer('workspace-file');
    return { ok: false, reason: 'unknown' };
  }
  const message = payload.message.trim();
  const withMessage = message === '' ? {} : { message };
  const refused =
    error instanceof CanopyClientError && REFUSALS.has(payload.kind);
  if (committing && !(refused && isRefusedBeforeStore(payload)))
    return { ok: false, reason: 'unknown' };
  if (!refused)
    return TRANSIENT.has(payload.kind)
      ? { ok: false, reason: 'offline' }
      : { ok: false, reason: 'rejected' };
  const { kind, code } = payload;
  if (kind === 'unauthenticated')
    return { ok: false, reason: 'unauthenticated' };
  if (kind === 'capability_unavailable')
    return { ok: false, reason: 'disabled' };
  if (code?.endsWith('.tooLarge') === true)
    return { ok: false, reason: 'too_large' };
  if (code?.endsWith('.unsupportedType') === true)
    return { ok: false, reason: 'unsupported_type' };
  if (kind === 'conflict' || kind === 'failed_precondition')
    return { ok: false, reason: 'conflict', ...withMessage };
  return { ok: false, reason: 'rejected', ...withMessage };
}

function base64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(
    'base64',
  );
}

export function createCloudWorkspaceFileUpload(
  options: CloudWorkspaceFileUploadOptions,
): (request: unknown) => Promise<CloudWorkspaceFileUploadResult> {
  let inFlight = 0;
  let active = 0;
  const waiting: (() => void)[] = [];
  const unknownUploads = createKeyedWriteHistory();

  function remembered(
    operationId: string,
    result: CloudWorkspaceFileUploadResult,
  ): CloudWorkspaceFileUploadResult {
    if (result.ok) unknownUploads.settle(operationId);
    else if (
      result.reason === 'unknown' ||
      unknownUploads.wasUnknown(operationId)
    ) {
      unknownUploads.markUnknown(operationId);
      return { ok: false, reason: 'unknown' };
    }
    return result;
  }

  async function takeSlot(): Promise<void> {
    if (active < MAX_ACTIVE_UPLOADS) {
      active += 1;
      return;
    }
    await new Promise<void>((resolve) => waiting.push(resolve));
  }

  function releaseSlot(): void {
    const next = waiting.shift();
    if (next === undefined) active -= 1;
    else next();
  }

  async function send(
    request: z.output<typeof requestSchema>,
  ): Promise<CloudWorkspaceFileUploadResult> {
    const { bytes } = request;
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const scope = { workspaceId: request.workspaceId };
    let dispatched = false;
    let committing = false;
    let artifactId: string;
    try {
      artifactId = await options.withWriter(async (instructions) => {
        dispatched = true;
        const opened = WorkerArtifactUploadOpenResultSchema.parse(
          await instructions.open({
            artifactId: `${WORKSPACE_FILE_PREFIX}${request.replaceFileId ?? ''}`,
            scope,
            name: request.name,
            mediaType: request.mimeType,
            sizeBytes: bytes.byteLength,
            sha256,
            ...(request.expectedVersionId === undefined
              ? {}
              : { expectedVersionId: request.expectedVersionId }),
            _meta: { idempotencyKey: request.operationId },
          }),
        );
        let offset = opened.nextOffset;
        while (offset < bytes.byteLength) {
          const next = WorkerArtifactUploadWriteResultSchema.parse(
            await instructions.write({
              scope,
              uploadId: opened.uploadId,
              offset,
              data: base64(
                bytes.subarray(offset, offset + opened.chunkSizeBytes),
              ),
            }),
          ).nextOffset;
          if (next <= offset) throw new Error('The upload did not advance.');
          offset = next;
        }
        committing = true;
        return WorkerArtifactSchema.parse(
          await instructions.commit({
            scope,
            uploadId: opened.uploadId,
            finalSizeBytes: bytes.byteLength,
            sha256,
          }),
        ).artifactId;
      });
    } catch (error) {
      return dispatched
        ? afterDispatch(error, committing)
        : beforeDispatch(error);
    }
    if (!artifactId.startsWith(WORKSPACE_FILE_PREFIX)) {
      logUnreadableUploadAnswer('workspace-file');
      return { ok: false, reason: 'unknown' };
    }
    return { ok: true, fileId: artifactId.slice(WORKSPACE_FILE_PREFIX.length) };
  }

  return async (input) => {
    if (!options.isEnabled()) return { ok: false, reason: 'disabled' };
    const parsed = requestSchema.safeParse(input);
    if (!parsed.success) return { ok: false, reason: 'rejected' };
    try {
      validateId(parsed.data.workspaceId, 'cloud workspace id');
      validateId(parsed.data.operationId, 'workspace file operation id');
      if (parsed.data.replaceFileId !== undefined)
        validateId(parsed.data.replaceFileId, 'workspace file id');
      if (parsed.data.expectedVersionId !== undefined)
        validateId(parsed.data.expectedVersionId, 'workspace file version id');
    } catch {
      return { ok: false, reason: 'rejected' };
    }
    if (parsed.data.bytes.byteLength > CLOUD_ATTACHMENT_MAX_BYTES)
      return { ok: false, reason: 'too_large' };
    if (!isCloudAttachmentMediaType(parsed.data.mimeType))
      return { ok: false, reason: 'unsupported_type' };
    if (inFlight >= MAX_IN_FLIGHT) return { ok: false, reason: 'rejected' };
    inFlight += 1;
    try {
      await takeSlot();
      try {
        return remembered(parsed.data.operationId, await send(parsed.data));
      } finally {
        releaseSlot();
      }
    } finally {
      inFlight -= 1;
    }
  };
}
