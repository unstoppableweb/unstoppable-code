// ---------------------------------------------------------------------------
// Web core artifact uploads and deletes (CAN-6108): `worker.artifact.upload.*`
// and `worker.artifact.delete` over a cloud chat's attachments
// (`attachment:<id>`, scoped by `chatId`) and a workspace's files
// (`workspace-file:<id>`, scoped by `workspaceId`).
//
// An upload spans calls that may reach any web pod, so its state lives in the
// private object bucket under `web-core-uploads/<uploadId>/`: the record,
// written once per opening; and under that opening's epoch, one object per
// chunk, named by its offset and created only if absent, so one write claims
// each offset, and the committed artifact, so a repeated commit stores
// nothing. The `uploadId` is derived from the caller and the open's key, so
// a retried open resumes its upload, or reopens it under a new epoch once
// expired, by one conditional overwrite of the record. Commit assembles the chunks inside the store
// service's upload slot, checks them against the declared size and hash, and
// hands them to the same services as the REST routes. The web core sweep
// deletes uploads after an hour. Deletes call the REST routes' services.
// `worker.artifact.download.open` answers an owned artifact's content route;
// `worker.artifact.download.read` answers a range of its bytes, for a caller
// with no web session to fetch that route (desktop main, CAN-6175 R8d).
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  WORKER_ARTIFACT_INSTRUCTION_DEFINITIONS,
  WORKER_ARTIFACT_QUERY_DEFINITIONS,
  WORKER_ARTIFACT_UPLOAD_CHUNK_MAX_BYTES,
  WorkerArtifactSchema,
  type CanopyWorkspaceScope,
  type WorkerArtifact,
  type WorkerArtifactDeleteParams,
  type WorkerArtifactDownloadOpenParams,
  type WorkerArtifactDownloadReadParams,
  type WorkerArtifactUploadCommitParams,
  type WorkerArtifactUploadOpenParams,
  type WorkerArtifactUploadWriteParams,
} from '@canopy/protocol/canopy-core';
import {
  CLOUD_ATTACHMENT_MAX_BYTES,
  CLOUD_ATTACHMENT_MEDIA_TYPES,
  isCloudAttachmentMediaType,
} from '@canopy/protocol/cloud-attachments';
import { CoreApiError } from '@/lib/agentic-core/core-facade';
import { isObjectStoreAvailable } from '@/lib/object-storage/config';
import { CLOUD_CHAT_CAPABILITIES } from '@/lib/canopy-client/cloud-capabilities';
import {
  CloudChatAttachmentError,
  deleteCloudChatAttachment,
  downloadCloudChatAttachment,
  uploadCloudChatAttachmentBytes,
} from '@/lib/cloud/cloud-chat-attachments';
import {
  CloudChatDeliverableError,
  downloadCloudChatDeliverable,
} from '@/lib/cloud/cloud-chat-deliverables';
import { CloudRepositoryError } from '@/lib/cloud/cloud-repository-errors';
import {
  CloudNotFoundError,
  CloudProvisioningLimitError,
  CloudWorkspaceProvisioningError,
  getOwnedChat,
  getOwnedWorkspace,
} from '@/lib/cloud/cloud-service';
import {
  CloudWorkspaceFileError,
  downloadCloudWorkspaceFile,
  removeCloudWorkspaceFile,
  uploadCloudWorkspaceFileBytes,
} from '@/lib/cloud/cloud-workspace-files';
import { workspaceFilesEnabled } from '@/lib/cloud/workspace-files-capability';
import {
  deletePrivateObject,
  listPrivateObjects,
  readPrivateObject,
  writePrivateObject,
} from '@/lib/uploads/private-object-storage';
import { isUuid } from '@/lib/uuid';
import type { WebCoreSession } from '@/lib/web-core/connections';
import {
  defineWebCoreOperation,
  refuse,
  unservedScope,
  WEB_CORE_KEY_REUSED_MESSAGE,
  WebCoreError,
  type WebCoreDomainOperation,
} from '@/lib/web-core/operations';

const DEFS = WORKER_ARTIFACT_INSTRUCTION_DEFINITIONS;
const ROOT = 'web-core-uploads/';
export const ARTIFACT_UPLOAD_TTL_MS = 60 * 60 * 1000;
const CHUNK_SIZE_BYTES = WORKER_ARTIFACT_UPLOAD_CHUNK_MAX_BYTES;

type Kind = 'attachment' | 'workspace-file';
/** What a download reads: also a chat's deliverables (CAN-6587). */
type DownloadKind = Kind | 'deliverable';
const SCOPE_FIELD = {
  attachment: 'chatId',
  deliverable: 'chatId',
  'workspace-file': 'workspaceId',
} as const;

const UploadRecordSchema = z.strictObject({
  userId: z.number().int(),
  kind: z.enum(['attachment', 'workspace-file']),
  /** The chat or workspace. */
  ownerId: z.string(),
  /** The workspace file a new version is for. */
  fileId: z.string().nullable(),
  expectedVersionId: z.string().nullable(),
  name: z.string(),
  mediaType: z.enum(CLOUD_ATTACHMENT_MEDIA_TYPES),
  sizeBytes: z.number().int(),
  sha256: z.string(),
  /** This opening's: its chunks and commit live under it. */
  epoch: z.string(),
  createdAt: z.string(),
});
type UploadRecord = z.output<typeof UploadRecordSchema>;

const recordKey = (uploadId: string): string =>
  `${ROOT}${uploadId}/upload.json`;
const committedKey = (uploadId: string, epoch: string): string =>
  `${ROOT}${uploadId}/${epoch}/committed.json`;
const chunkPrefix = (uploadId: string, epoch: string): string =>
  `${ROOT}${uploadId}/${epoch}/chunks/`;
const chunkKey = (uploadId: string, epoch: string, offset: number): string =>
  `${chunkPrefix(uploadId, epoch)}${String(offset).padStart(12, '0')}`;
const CHUNK_NAME = /\/chunks\/(\d{12})$/;

/** The caller's upload for an open key, as a version 5 UUID. */
function uploadIdFor(userId: number, key: string): string {
  const hex = createHash('sha256').update(`${userId}\n${key}`).digest('hex');
  const variant = ((Number.parseInt(hex.charAt(16), 16) & 3) | 8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const uploadNotFound = (): WebCoreError =>
  refuse('not_found', 'The upload was not found or has expired.', {
    code: 'worker.artifact.upload.notFound',
  });
const invalidState = (message: string): WebCoreError =>
  refuse('failed_precondition', message, {
    code: 'worker.artifact.upload.invalidState',
  });

function kindAvailable(kind: DownloadKind): boolean {
  if (kind === 'deliverable')
    return CLOUD_CHAT_CAPABILITIES.chatDeliverables === true;
  return kind === 'attachment'
    ? CLOUD_CHAT_CAPABILITIES.chatAttachments === true
    : workspaceFilesEnabled();
}

/** The typed id's kind and item, or a refusal naming the field. */
function parseArtifactId(artifactId: string): {
  kind: Kind;
  itemId: string;
} {
  const at = artifactId.indexOf(':');
  const prefix = artifactId.slice(0, Math.max(at, 0));
  if (prefix !== 'attachment' && prefix !== 'workspace-file')
    throw refuse(
      'invalid_argument',
      'The artifact kind is not one this core uploads or deletes.',
      { details: { field: 'artifactId' } },
    );
  return { kind: prefix, itemId: artifactId.slice(at + 1) };
}

/** The typed id of something a download reads, or a refusal naming the field. */
function parseDownloadId(artifactId: string): {
  kind: DownloadKind;
  itemId: string;
} {
  const at = artifactId.indexOf(':');
  if (artifactId.slice(0, Math.max(at, 0)) === 'deliverable')
    return { kind: 'deliverable', itemId: artifactId.slice(at + 1) };
  return parseArtifactId(artifactId);
}

/** Whether the caller owns the chat or workspace `ownerId` names. */
async function owns(
  session: WebCoreSession,
  kind: DownloadKind,
  ownerId: string,
): Promise<boolean> {
  if (kind === 'attachment' || kind === 'deliverable')
    return (await getOwnedChat(session.user.id, ownerId)) !== null;
  return getOwnedWorkspace(session.user.id, ownerId).then(
    () => true,
    (error: unknown) => {
      if (error instanceof CloudNotFoundError) return false;
      throw error;
    },
  );
}

/** The scope's chat or workspace for `kind`, checked served and on. */
function scopedOwner(
  session: WebCoreSession,
  kind: DownloadKind,
  scope: CanopyWorkspaceScope,
): string {
  const field = SCOPE_FIELD[kind];
  const unserved = unservedScope(session, scope, [field], [field]);
  if (unserved !== null) throw unserved;
  if (!kindAvailable(kind))
    throw refuse(
      'capability_unavailable',
      `This core does not serve ${kind}s.`,
    );
  return scope[field] ?? '';
}

function isMissing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 404
  );
}

/** A private-object store failure that is not a missing object (CAN-6924). */
class StoreFailure extends Error {}

/**
 * An upload's private-object list or write; any failure, a 404 from a missing
 * bucket included, is a {@link StoreFailure}.
 */
async function stored<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (cause) {
    throw new StoreFailure('The private store failed.', { cause });
  }
}

/** A read of one object: a 404 is that object missing, not a store failure. */
async function storedRead(key: string): Promise<Buffer> {
  try {
    return await readPrivateObject(key);
  } catch (cause) {
    if (isMissing(cause)) throw cause;
    throw new StoreFailure('The private store failed.', { cause });
  }
}

/**
 * An upload call's store failure as a typed refusal, in the text the untyped
 * failure showed (CAN-6924): a store this host never configured as a
 * rejection no retry clears, and a configured store's failure `unavailable`
 * with the operation's own retry.
 */
async function refusingStoreFailure<T>(
  run: Promise<T>,
  retry: 'same_idempotency_key' | 'same_request',
): Promise<T> {
  try {
    return await run;
  } catch (error) {
    if (!(error instanceof StoreFailure)) throw error;
    throw isObjectStoreAvailable('private')
      ? refuse('unavailable', 'The operation failed.', {
          retry: { kind: retry },
          cause: error.cause,
        })
      : refuse('internal', 'The operation failed.', {
          code: 'worker.artifact.upload.storageNotConfigured',
          cause: error.cause,
        });
  }
}

async function readJson(key: string): Promise<unknown> {
  try {
    return JSON.parse((await storedRead(key)).toString('utf8'));
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

async function readRecord(uploadId: string): Promise<UploadRecord | null> {
  const record = UploadRecordSchema.safeParse(
    await readJson(recordKey(uploadId)),
  );
  return record.success ? record.data : null;
}

/**
 * The record with a generation no newer than it: listed first, so a record
 * replaced in between only makes a write conditioned on it fail.
 */
async function readRecordGeneration(
  uploadId: string,
): Promise<{ record: UploadRecord; generation: string } | null> {
  const key = recordKey(uploadId);
  const listed = (await stored(listPrivateObjects(key))).find(
    ({ name }) => name === key,
  );
  const record = listed === undefined ? null : await readRecord(uploadId);
  return listed === undefined || record === null
    ? null
    : { record, generation: listed.generation };
}

const expired = (record: UploadRecord): boolean =>
  Date.now() - Date.parse(record.createdAt) > ARTIFACT_UPLOAD_TTL_MS;

/** Deletes every object of the upload. */
async function removeUpload(uploadId: string): Promise<void> {
  for (const { name } of await stored(
    listPrivateObjects(`${ROOT}${uploadId}/`),
  ))
    await stored(deletePrivateObject(name));
}

/** The caller's live upload, checked against `scope` when one is given. */
async function uploadOf(
  session: WebCoreSession,
  uploadId: string,
  scope: CanopyWorkspaceScope | undefined,
): Promise<UploadRecord> {
  // The id names an object prefix: only a UUID reaches the bucket.
  if (!isUuid(uploadId)) throw uploadNotFound();
  const record = await readRecord(uploadId);
  if (record === null || record.userId !== session.user.id || expired(record))
    throw uploadNotFound();
  if (scope !== undefined) {
    const unserved = unservedScope(session, scope, ['chatId', 'workspaceId']);
    if (unserved !== null) throw unserved;
    const { chatId, workspaceId } = scope;
    const expected = record.kind === 'attachment' ? chatId : workspaceId;
    const other = record.kind === 'attachment' ? workspaceId : chatId;
    if (
      other !== undefined ||
      (expected !== undefined && expected !== record.ownerId)
    )
      throw uploadNotFound();
  }
  if (!kindAvailable(record.kind))
    throw refuse(
      'capability_unavailable',
      `This core does not serve ${record.kind}s.`,
    );
  return record;
}

/** The upload's chunks by offset, each with its end. */
async function chunksOf(
  uploadId: string,
  epoch: string,
): Promise<{ name: string; offset: number; end: number }[]> {
  return (await stored(listPrivateObjects(chunkPrefix(uploadId, epoch))))
    .flatMap(({ name, sizeBytes }) => {
      const match = CHUNK_NAME.exec(name);
      if (match === null) return [];
      const offset = Number(match[1]);
      return [{ name, offset, end: offset + sizeBytes }];
    })
    .sort((a, b) => a.offset - b.offset);
}

/** Where the bytes written from 0 without a gap end. */
function contiguousEnd(chunks: readonly { offset: number; end: number }[]) {
  let end = 0;
  for (const chunk of chunks) if (chunk.offset === end) end = chunk.end;
  return end;
}

async function open(
  session: WebCoreSession,
  params: WorkerArtifactUploadOpenParams,
) {
  const { kind, itemId } = parseArtifactId(params.artifactId);
  const versioned = params.expectedVersionId !== undefined;
  if (
    kind === 'attachment'
      ? itemId !== '' || versioned
      : (itemId !== '') !== versioned
  )
    throw refuse(
      'invalid_argument',
      'Open names the kind only, or a workspace file with its expected version.',
      { details: { field: 'artifactId' } },
    );
  const ownerId = scopedOwner(session, kind, params.scope);
  if (params.name.length === 0 || params.name.length > 1024)
    throw refuse('invalid_argument', 'The file name is empty or too long.', {
      details: { field: 'name' },
    });
  const { mediaType } = params;
  if (!isCloudAttachmentMediaType(mediaType))
    throw refuse('invalid_argument', 'The media type is not supported.', {
      code: 'worker.artifact.upload.unsupportedType',
      details: { field: 'mediaType' },
    });
  if (params.sizeBytes > CLOUD_ATTACHMENT_MAX_BYTES)
    throw refuse('resource_exhausted', 'The file is too large.', {
      code: 'worker.artifact.upload.tooLarge',
      details: { maxBytes: CLOUD_ATTACHMENT_MAX_BYTES },
    });
  if (!(await owns(session, kind, ownerId)))
    throw refuse(
      'not_found',
      `The ${kind}'s ${SCOPE_FIELD[kind]} was not found.`,
    );
  const uploadId = uploadIdFor(session.user.id, params._meta.idempotencyKey);
  // In the schema's key order: the replay check compares serializations.
  const opening: UploadRecord = {
    userId: session.user.id,
    kind,
    ownerId,
    fileId: itemId === '' ? null : itemId,
    expectedVersionId: params.expectedVersionId ?? null,
    name: params.name,
    mediaType,
    sizeBytes: params.sizeBytes,
    sha256: params.sha256,
    epoch: randomUUID(),
    createdAt: new Date().toISOString(),
  };
  const claim = async (precondition: {
    ifAbsent?: true;
    ifGeneration?: string;
  }): Promise<UploadRecord | null> =>
    (await stored(
      writePrivateObject({
        filePath: recordKey(uploadId),
        bytes: new TextEncoder().encode(JSON.stringify(opening)),
        contentType: 'application/json',
        ...precondition,
      }),
    ))
      ? opening
      : ((await readRecordGeneration(uploadId))?.record ?? null);
  const found = await readRecordGeneration(uploadId);
  // An expired upload reopens under the same id, so Core's write key holds.
  // One conditional overwrite of its record claims it; a concurrent open
  // that loses reads the winner's. The new epoch leaves the old chunks to
  // the sweep, so nothing a winner wrote is ever deleted here.
  const record =
    found === null
      ? await claim({ ifAbsent: true })
      : expired(found.record)
        ? await claim({ ifGeneration: found.generation })
        : found.record;
  if (record === null || expired(record))
    throw refuse('unavailable', 'The upload is being reopened.', {
      retry: { kind: 'same_idempotency_key' },
    });
  if (
    JSON.stringify({ ...record, epoch: '', createdAt: '' }) !==
    JSON.stringify({ ...opening, epoch: '', createdAt: '' })
  )
    throw refuse('invalid_argument', WEB_CORE_KEY_REUSED_MESSAGE);
  return {
    artifact: {
      artifactId: params.artifactId,
      name: record.name,
      mediaType: record.mediaType,
      sizeBytes: record.sizeBytes,
      sha256: record.sha256,
      storageState: 'pending' as const,
      createdAt: record.createdAt,
    },
    uploadId,
    chunkSizeBytes: CHUNK_SIZE_BYTES,
    nextOffset: contiguousEnd(await chunksOf(uploadId, record.epoch)),
  };
}

async function write(
  session: WebCoreSession,
  params: WorkerArtifactUploadWriteParams,
) {
  const record = await uploadOf(session, params.uploadId, params.scope);
  // Node's decoder skips characters outside the alphabet: only data that
  // re-encodes to itself is canonical.
  const bytes = Buffer.from(params.data, 'base64');
  if (bytes.toString('base64') !== params.data)
    throw refuse('invalid_argument', 'The chunk data is not base64.', {
      details: { field: 'data' },
    });
  const end = params.offset + bytes.byteLength;
  // Every chunk but the last is exactly chunkSizeBytes, so a file is at most
  // ceil(size / chunkSizeBytes) chunks: three under the 10 MiB limit.
  if (
    bytes.byteLength !==
    Math.min(CHUNK_SIZE_BYTES, record.sizeBytes - params.offset)
  )
    throw refuse(
      'invalid_argument',
      'A chunk is chunkSizeBytes long, or the rest of the file.',
      { details: { field: 'data' } },
    );
  const chunks = await chunksOf(params.uploadId, record.epoch);
  const nextOffset = contiguousEnd(chunks);
  const key = chunkKey(params.uploadId, record.epoch, params.offset);
  if (!chunks.some((chunk) => chunk.offset === params.offset)) {
    if (params.offset < nextOffset)
      throw refuse('conflict', 'Bytes were already written at this offset.');
    if (params.offset > nextOffset)
      throw invalidState('The chunk skips bytes not yet written.');
    if (
      await stored(
        writePrivateObject({
          filePath: key,
          bytes: new Uint8Array(bytes),
          contentType: 'application/octet-stream',
          ifAbsent: true,
        }),
      )
    )
      return { nextOffset: end };
  }
  // A lost reply's retry, or a concurrent write that claimed the offset
  // first: the same bytes answer again; others conflict.
  if ((await storedRead(key)).equals(bytes))
    return { nextOffset: Math.max(nextOffset, end) };
  throw refuse('conflict', 'Other bytes were written at this offset.');
}

/** A store service's refusal as the same refusal on the wire; null if none. */
function storeRefusal(error: unknown): WebCoreError | null {
  if (error instanceof WebCoreError) return error;
  if (error instanceof CloudNotFoundError)
    return refuse('not_found', 'The workspace was not found.', {
      code: 'worker.artifact.upload.notFound',
    });
  if (error instanceof CloudRepositoryError)
    return invalidState('This workspace cannot take files.');
  if (
    error instanceof CloudProvisioningLimitError ||
    error instanceof CloudWorkspaceProvisioningError
  )
    return refuse('unavailable', error.message, {
      retry: { kind: 'same_request', delayMs: error.retryAfterSeconds * 1000 },
    });
  if (
    !(error instanceof CloudChatAttachmentError) &&
    !(error instanceof CloudWorkspaceFileError) &&
    !(error instanceof CoreApiError)
  )
    return null;
  // Core's own message stays server-side.
  const message =
    error instanceof CoreApiError ? 'The file was refused.' : error.message;
  const { status } = error;
  if (status === 404 || status === 410)
    return refuse('not_found', message, {
      code: 'worker.artifact.upload.notFound',
    });
  if (status === 409)
    return refuse('conflict', message, {
      code: 'worker.artifact.upload.revisionConflict',
    });
  if (status === 413)
    return refuse('resource_exhausted', message, {
      code: 'worker.artifact.upload.tooLarge',
    });
  if (status === 415)
    return refuse('invalid_argument', message, {
      code: 'worker.artifact.upload.unsupportedType',
    });
  if (status === 429)
    return refuse('resource_exhausted', message, {
      code: 'worker.artifact.upload.busy',
      retry: {
        kind: 'same_request',
        delayMs:
          (error instanceof CloudChatAttachmentError
            ? (error.retryAfterSeconds ?? 1)
            : 1) * 1000,
      },
    });
  if (status >= 500)
    return refuse('unavailable', 'The file could not be stored.', {
      retry: { kind: 'same_request' },
    });
  return refuse('invalid_argument', message);
}

/** The bytes `bytes` answers, stored as the upload's attachment or file. */
async function store(
  session: WebCoreSession,
  uploadId: string,
  record: UploadRecord,
  bytes: () => Promise<Uint8Array>,
): Promise<WorkerArtifact> {
  const createdAt = new Date().toISOString();
  if (record.kind === 'attachment') {
    const chat = await getOwnedChat(record.userId, record.ownerId);
    if (chat === null) throw uploadNotFound();
    const uploaded = await uploadCloudChatAttachmentBytes({
      userId: record.userId,
      chat,
      bytes,
      filename: record.name,
      mediaType: record.mediaType,
      signal: session.request.signal,
    });
    return {
      artifactId: `attachment:${uploaded.attachmentId}`,
      name: uploaded.filename,
      mediaType: uploaded.mediaType,
      sizeBytes: uploaded.size,
      sha256: uploaded.contentSha256,
      storageState: 'available',
      createdAt,
      source: uploaded.source,
    };
  }
  const row = await uploadCloudWorkspaceFileBytes({
    userId: record.userId,
    workspaceId: record.ownerId,
    mediaType: record.mediaType,
    filename: record.name,
    contentLength: String(record.sizeBytes),
    bytes,
    signal: session.request.signal,
    // Core's write key, so a commit retried after a lost reply writes once.
    operationId: uploadId,
    ...(record.fileId === null
      ? {}
      : {
          replaceFileId: record.fileId,
          expectedVersionId: record.expectedVersionId ?? undefined,
        }),
  });
  return {
    artifactId: `workspace-file:${row.id}`,
    name: row.name,
    mediaType: row.version.mediaType,
    sizeBytes: row.version.size,
    sha256: row.version.contentSha256,
    storageState: 'available',
    createdAt: new Date(row.createdAt).toISOString(),
  };
}

async function commit(
  session: WebCoreSession,
  params: WorkerArtifactUploadCommitParams,
): Promise<WorkerArtifact> {
  const record = await uploadOf(session, params.uploadId, params.scope);
  const committed = WorkerArtifactSchema.safeParse(
    await readJson(committedKey(params.uploadId, record.epoch)),
  );
  if (committed.success) return committed.data;
  const mismatch = (field: string): WebCoreError =>
    refuse(
      'invalid_argument',
      "The file's size or digest doesn't match its bytes.",
      {
        code: 'worker.artifact.upload.digestMismatch',
        details: { field },
      },
    );
  // Checked before any byte is read, so a bad commit costs one listing.
  if (params.finalSizeBytes !== record.sizeBytes)
    throw mismatch('finalSizeBytes');
  if (params.sha256 !== record.sha256) throw mismatch('sha256');
  const chunks = await chunksOf(params.uploadId, record.epoch);
  let end = 0;
  for (const chunk of chunks) {
    if (chunk.offset !== end)
      throw invalidState('The written bytes have a gap.');
    end = chunk.end;
  }
  if (end !== record.sizeBytes)
    throw invalidState('Not all of the file has been written.');
  // Read inside the store service's upload slot.
  const assembled = async (): Promise<Uint8Array> => {
    const parts: Buffer[] = [];
    for (const { name } of chunks) parts.push(await storedRead(name));
    const bytes = new Uint8Array(Buffer.concat(parts));
    if (createHash('sha256').update(bytes).digest('hex') !== record.sha256) {
      // Written chunks never change, so this upload can never commit.
      await removeUpload(params.uploadId);
      throw mismatch('sha256');
    }
    return bytes;
  };
  let artifact: WorkerArtifact;
  try {
    artifact = await store(session, params.uploadId, record, assembled);
  } catch (error) {
    throw storeRefusal(error) ?? error;
  }
  await stored(
    writePrivateObject({
      filePath: committedKey(params.uploadId, record.epoch),
      bytes: new TextEncoder().encode(JSON.stringify(artifact)),
      contentType: 'application/json',
    }),
  );
  return artifact;
}

async function remove(
  session: WebCoreSession,
  params: WorkerArtifactDeleteParams,
) {
  const { kind, itemId } = parseArtifactId(params.artifactId);
  const ownerId = scopedOwner(session, kind, params.scope);
  const notFound = () =>
    refuse('not_found', 'The artifact was not found.', {
      code: 'worker.artifact.notFound',
    });
  if (itemId === '') throw notFound();
  try {
    if (kind === 'attachment')
      await deleteCloudChatAttachment({
        userId: session.user.id,
        chatId: ownerId,
        attachmentId: itemId,
        signal: session.request.signal,
      });
    else
      await removeCloudWorkspaceFile({
        userId: session.user.id,
        workspaceId: ownerId,
        fileId: itemId,
      });
  } catch (error) {
    if (error instanceof CloudNotFoundError) throw notFound();
    if (error instanceof CloudRepositoryError)
      throw refuse('failed_precondition', 'This workspace cannot take files.');
    if (
      error instanceof CloudChatAttachmentError ||
      error instanceof CloudWorkspaceFileError ||
      error instanceof CoreApiError
    ) {
      if (error.status === 404 || error.status === 410) throw notFound();
      if (error.status >= 500 || error.status === 429)
        throw refuse('unavailable', 'The artifact could not be deleted.', {
          retry: { kind: 'same_request' },
        });
      throw refuse('invalid_argument', 'The artifact was refused.');
    }
    throw error;
  }
  return { artifactId: params.artifactId, storageState: 'deleted' as const };
}

async function openDownload(
  session: WebCoreSession,
  params: WorkerArtifactDownloadOpenParams,
) {
  const { kind, itemId } = parseDownloadId(params.artifactId);
  const ownerId = scopedOwner(session, kind, params.scope);
  // The ids become route segments: only UUIDs reach them.
  if (
    !isUuid(ownerId) ||
    !isUuid(itemId) ||
    !(await owns(session, kind, ownerId))
  )
    throw refuse('not_found', 'The artifact was not found.', {
      code: 'worker.artifact.notFound',
    });
  // shortcut: returns the cookie-authenticated content route, so only a browser with the web session can fetch it; other clients read bytes with worker.artifact.download.read, or mint a signed URL if streaming them matters
  return {
    contentPath:
      kind === 'workspace-file'
        ? `/cloud/workspaces/${encodeURIComponent(ownerId)}/files/${itemId}/content`
        : `/cloud/chats/${encodeURIComponent(ownerId)}/${kind === 'attachment' ? 'attachments' : 'deliverables'}/${itemId}/content`,
  };
}

/** `[offset, offset + length)` of `body` and the body's whole size. */
async function rangeOf(
  body: ReadableStream<Uint8Array> | null,
  offset: number,
  length: number,
): Promise<{ bytes: Buffer; sizeBytes: number }> {
  const kept: Uint8Array[] = [];
  let sizeBytes = 0;
  if (body !== null)
    for await (const chunk of body) {
      const start = Math.max(offset - sizeBytes, 0);
      const end = Math.min(offset + length - sizeBytes, chunk.byteLength);
      if (start < end) kept.push(chunk.subarray(start, end));
      sizeBytes += chunk.byteLength;
    }
  return { bytes: Buffer.concat(kept), sizeBytes };
}

async function readDownload(
  session: WebCoreSession,
  params: WorkerArtifactDownloadReadParams,
) {
  const { kind, itemId } = parseDownloadId(params.artifactId);
  const ownerId = scopedOwner(session, kind, params.scope);
  const notFound = () =>
    refuse('not_found', 'The artifact was not found.', {
      code: 'worker.artifact.notFound',
    });
  if (!isUuid(ownerId) || !isUuid(itemId)) throw notFound();
  let response: Response;
  try {
    // A deliverable is read from the chat the scope names, which the caller
    // must own; one of another chat's sessions is not found there.
    response =
      kind === 'deliverable'
        ? await downloadCloudChatDeliverable({
            userId: session.user.id,
            chatId: ownerId,
            deliverableId: itemId,
            signal: session.request.signal,
          })
        : kind === 'attachment'
          ? await downloadCloudChatAttachment({
              userId: session.user.id,
              chatId: ownerId,
              attachmentId: itemId,
              signal: session.request.signal,
            })
          : await downloadCloudWorkspaceFile({
              userId: session.user.id,
              workspaceId: ownerId,
              fileId: itemId,
              signal: session.request.signal,
            });
  } catch (error) {
    if (error instanceof CloudNotFoundError) throw notFound();
    if (
      error instanceof CloudChatAttachmentError ||
      error instanceof CloudChatDeliverableError ||
      error instanceof CloudWorkspaceFileError ||
      error instanceof CoreApiError
    ) {
      if (error.status === 404 || error.status === 410) throw notFound();
      if (error.status >= 500 || error.status === 429)
        throw refuse('unavailable', 'The artifact could not be read.', {
          retry: { kind: 'same_request' },
        });
      throw refuse('invalid_argument', 'The artifact was refused.');
    }
    throw error;
  }
  // shortcut: Core serves no ranges, so each range reads the stream through to
  // learn the size; attachments are at most 10 MiB. Ask Core for ranges if
  // larger workspace files come this way often.
  const { bytes, sizeBytes } = await rangeOf(
    response.body,
    params.offset,
    params.length,
  );
  if (params.offset > sizeBytes)
    throw refuse('invalid_argument', 'The offset is past the artifact.', {
      details: { field: 'offset' },
    });
  const end = params.offset + bytes.byteLength;
  return {
    sizeBytes,
    offset: params.offset,
    data: bytes.toString('base64'),
    nextOffset: end < sizeBytes ? end : null,
  };
}

/** Deletes upload objects older than the upload lifetime; answers how many. */
export async function sweepWebCoreArtifactUploads(
  limit: number,
): Promise<number> {
  const cutoff = Date.now() - ARTIFACT_UPLOAD_TTL_MS;
  // shortcut: lists every upload object each run; uploads live an hour, so
  // the prefix stays small. Upgrade to a bucket lifecycle rule if it grows.
  const expired = (await listPrivateObjects(ROOT))
    .filter(({ createdAt }) => createdAt.getTime() <= cutoff)
    .slice(0, limit);
  // Only the generation listed: an upload reopened since keeps its objects.
  for (const { name, generation } of expired)
    await deletePrivateObject(name, generation);
  return expired.length;
}

const available = (): boolean =>
  kindAvailable('attachment') || kindAvailable('workspace-file');

export const WEB_CORE_ARTIFACT_UPLOAD_OPERATIONS: Readonly<
  Record<string, WebCoreDomainOperation>
> = {
  'worker.artifact.upload.open': defineWebCoreOperation(
    'worker.artifact.upload.open',
    DEFS['worker.artifact.upload.open'],
    // Keyed: an outage replays by its key.
    ({ session, params }) =>
      refusingStoreFailure(open(session, params), 'same_idempotency_key'),
    available,
  ),
  'worker.artifact.upload.write': defineWebCoreOperation(
    'worker.artifact.upload.write',
    DEFS['worker.artifact.upload.write'],
    ({ session, params }) =>
      refusingStoreFailure(write(session, params), 'same_request'),
    available,
  ),
  'worker.artifact.upload.commit': defineWebCoreOperation(
    'worker.artifact.upload.commit',
    DEFS['worker.artifact.upload.commit'],
    ({ session, params }) =>
      refusingStoreFailure(commit(session, params), 'same_request'),
    available,
  ),
  'worker.artifact.delete': defineWebCoreOperation(
    'worker.artifact.delete',
    DEFS['worker.artifact.delete'],
    ({ session, params }) => remove(session, params),
    available,
  ),
  'worker.artifact.download.open': defineWebCoreOperation(
    'worker.artifact.download.open',
    WORKER_ARTIFACT_QUERY_DEFINITIONS['worker.artifact.download.open'],
    ({ session, params }) => openDownload(session, params),
    available,
  ),
  'worker.artifact.download.read': defineWebCoreOperation(
    'worker.artifact.download.read',
    WORKER_ARTIFACT_QUERY_DEFINITIONS['worker.artifact.download.read'],
    ({ session, params }) => readDownload(session, params),
    available,
  ),
};
