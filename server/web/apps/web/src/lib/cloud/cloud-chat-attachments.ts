import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  CLOUD_ATTACHMENT_FILENAME_MAX_BYTES,
  CLOUD_ATTACHMENT_MAX_BYTES,
  CLOUD_ATTACHMENTS_MAX_PER_MESSAGE,
  cloudAttachmentFilenameByteLength,
  isCloudAttachmentMediaType,
  isCloudImageAttachmentMediaType,
  truncateCloudAttachmentFilename,
  type CloudAttachmentMediaType,
} from '@canopy/protocol/cloud-attachments';
import {
  CoreApiError,
  coreSessionAttachmentContentSource,
  getCoreFacade,
  type CoreFacade,
} from '@/lib/agentic-core/core-facade';
import type {
  CoreAttachmentRef,
  CoreUserContextItem,
} from '@/lib/agentic-core/types';
import {
  chatLineageSessionIds,
  chatTranscriptSessionIds,
  getOwnedChat,
  type OwnedChat,
} from '@/lib/cloud/cloud-service';
import {
  RequestBodyTooLargeError,
  contentLengthExceeds,
  readRequestBodyWithLimit,
  readChunkWithDeadline,
  DEFAULT_REQUEST_BODY_TOTAL_TIMEOUT_MS,
} from '@/lib/uploads/request-body-limit';
import { acquireUserUploadSlot } from '@/lib/uploads/user-upload-slots';
import { isUuid } from '@/lib/uuid';
import { loggerFor } from '@/lib/logger';
import type { CloudChatAttachmentTransferRecord } from '@/lib/cloud/cloud-chat-attachment-transfers';

// These slots are shared with portal chat attachment uploads
// (apps/web/src/lib/portal/chat-attachment-service.ts) via acquireUserUploadSlot:
// three in-flight portal uploads will 429 a cloud-chat upload for the same user.
const MAX_CONCURRENT_UPLOADS_PER_USER = 3;
const logger = loggerFor('cloud-chat-attachments');
const attachmentFields = new Set([
  'attachmentId',
  'filename',
  'mediaType',
  'size',
  'contentSha256',
  'storageKind',
  'source',
]);

export class CloudChatAttachmentError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'CloudChatAttachmentError';
  }
}

export async function uploadCloudChatAttachment(args: {
  userId: number;
  chatId: string;
  request: Request;
  core?: CoreFacade;
  now?: () => number;
}): Promise<CoreAttachmentRef> {
  const chat = await getOwnedChat(args.userId, args.chatId);
  if (chat === null) throw new CloudChatAttachmentError(404, 'chat not found');
  const mediaType = args.request.url
    ? new URL(args.request.url).searchParams.get('mediaType')
    : null;
  if (!isCloudAttachmentMediaType(mediaType)) {
    throw new CloudChatAttachmentError(
      415,
      'attachment media type is not supported',
    );
  }
  if (
    contentLengthExceeds(
      args.request.headers.get('content-length'),
      CLOUD_ATTACHMENT_MAX_BYTES,
    )
  ) {
    throw new RequestBodyTooLargeError();
  }
  return uploadCloudChatAttachmentBytes({
    userId: args.userId,
    chat,
    bytes: () =>
      readRequestBodyWithLimit(args.request, CLOUD_ATTACHMENT_MAX_BYTES),
    filename: new URL(args.request.url).searchParams.get('filename'),
    mediaType,
    signal: args.request.signal,
    ...(args.core === undefined ? {} : { core: args.core }),
    ...(args.now === undefined ? {} : { now: args.now }),
  });
}

/**
 * One attachment's bytes into an owned chat's Core session: the REST route
 * and `core.chat.attachment.upload` (CAN-5988) share it. Holds one of the
 * user's upload slots while it reads and uploads, normalizes the filename,
 * and checks Core's metadata against the bytes.
 */
export async function uploadCloudChatAttachmentBytes(args: {
  userId: number;
  chat: { readonly accountId: string; readonly coreAgentSessionId: string };
  /** The bytes, read once the slot is held. */
  bytes: () => Promise<ArrayBuffer | Uint8Array>;
  filename: string | null;
  mediaType: CloudAttachmentMediaType;
  signal?: AbortSignal;
  core?: CoreFacade;
  now?: () => number;
}): Promise<CoreAttachmentRef> {
  const release = acquireUpload(args.userId);
  if (release === null) {
    throw new CloudChatAttachmentError(
      429,
      'too many attachment uploads are in progress',
      undefined,
      1,
    );
  }
  try {
    const bytes = new Uint8Array(await args.bytes());
    const filename = normalizedFilename(
      args.filename,
      args.mediaType,
      args.now?.() ?? Date.now(),
    );
    const contentSha256 = createHash('sha256').update(bytes).digest('hex');
    const uploaded = await (
      args.core ?? getCoreFacade()
    ).uploadSessionAttachment(
      args.chat.accountId,
      args.chat.coreAgentSessionId,
      bytes,
      {
        filename,
        mediaType: args.mediaType,
        contentSha256,
        ...(args.signal === undefined ? {} : { signal: args.signal }),
      },
    );
    if (
      uploaded.filename !== filename ||
      uploaded.mediaType !== args.mediaType ||
      uploaded.size !== bytes.byteLength ||
      uploaded.contentSha256 !== contentSha256 ||
      uploaded.storageKind !== 'blob'
    ) {
      throw new CloudChatAttachmentError(
        502,
        'agentic-core returned mismatched attachment metadata',
      );
    }
    return uploaded;
  } finally {
    release();
  }
}

/**
 * The owned chat's attachment inventory (REG-2871 C2).
 *
 * Blob-backed, so there is no sandbox to wake and nothing to bill: unlike the
 * sandbox file routes this never touches spendability or the wake header.
 */
export async function listCloudChatAttachments(args: {
  userId: number;
  chatId: string;
  signal?: AbortSignal;
  core?: CoreFacade;
}): Promise<readonly CoreAttachmentRef[]> {
  const chat = await getOwnedChat(args.userId, args.chatId);
  if (chat === null) throw new CloudChatAttachmentError(404, 'chat not found');
  return (args.core ?? getCoreFacade()).listSessionAttachments(
    chat.accountId,
    chat.coreAgentSessionId,
    args.signal,
  );
}

/**
 * Raw byte response for one of the owned chat's attachments. Returned live so
 * the route can pipe `body` straight to the browser instead of buffering it.
 */
/**
 * One of the chat's user attachments: from its current session, else from
 * the earlier sessions of its chain (REG-3022 C3), newest first, because an
 * attachment on a message from before a worktree rebuild lives on the
 * session that message was sent to. The sessions come from the chain the
 * server builds for this chat only. Core's own refusal otherwise.
 */
/** Core paths are built from the ID, so `..` would address the session itself. */
function assertAttachmentId(attachmentId: string): void {
  if (!isUuid(attachmentId))
    throw new CloudChatAttachmentError(400, 'invalid attachment id');
}

export async function downloadCloudChatAttachment(args: {
  userId: number;
  chatId: string;
  attachmentId: string;
  signal?: AbortSignal;
  core?: CoreFacade;
}): Promise<Response> {
  assertAttachmentId(args.attachmentId);
  const chat = await getOwnedChat(args.userId, args.chatId);
  if (chat === null) throw new CloudChatAttachmentError(404, 'chat not found');
  const core = args.core ?? getCoreFacade();
  const sessions = await chatTranscriptSessionIds(chat);
  let notFound: CoreApiError | undefined;
  for (const sessionId of [...sessions].reverse()) {
    try {
      return await core.downloadSessionAttachment(
        chat.accountId,
        sessionId,
        args.attachmentId,
        args.signal,
      );
    } catch (error) {
      if (!(error instanceof CoreApiError) || error.status !== 404) throw error;
      notFound ??= error;
    }
  }
  throw notFound ?? new CoreApiError(404, 'attachment not found');
}

export async function deleteCloudChatAttachment(args: {
  userId: number;
  chatId: string;
  attachmentId: string;
  signal?: AbortSignal;
  core?: CoreFacade;
}): Promise<void> {
  assertAttachmentId(args.attachmentId);
  const chat = await getOwnedChat(args.userId, args.chatId);
  if (chat === null) throw new CloudChatAttachmentError(404, 'chat not found');
  await (args.core ?? getCoreFacade()).deleteSessionAttachment(
    chat.accountId,
    chat.coreAgentSessionId,
    args.attachmentId,
    args.signal === undefined ? undefined : { signal: args.signal },
  );
}

/**
 * A turn's `cloudAttachments`, checked for shape only: no session is read,
 * so a route refuses a malformed request before anything addresses Core (a
 * rebuilt chat's continuation, REG-3022 FR-1). Undefined when there are none;
 * throws `CloudChatAttachmentError` (400) otherwise. The session-bound check
 * of each ref's source is `parseAdditionalContextItems`.
 */
export function parseCloudAttachmentRefs(
  value: unknown,
): readonly CoreAttachmentRef[] | undefined {
  if (value === undefined || (Array.isArray(value) && value.length === 0)) {
    return undefined;
  }
  if (
    !Array.isArray(value) ||
    value.length > CLOUD_ATTACHMENTS_MAX_PER_MESSAGE
  ) {
    throw invalidRefs();
  }
  const candidates: readonly unknown[] = value;
  return candidates.map(parseAttachmentRefShape);
}

export function parseAdditionalContextItems(
  value: unknown,
  scope: {
    coreBaseUrl: string;
    accountId: string;
    sessionId: string;
  },
): CoreUserContextItem[] | undefined {
  return parseCloudAttachmentRefs(value)?.map((attachment) => {
    const expectedSource = coreSessionAttachmentContentSource(
      scope.coreBaseUrl,
      scope.accountId,
      scope.sessionId,
      attachment.attachmentId,
    );
    if (attachment.source !== expectedSource) throw invalidRefs();
    return {
      kind: isCloudImageAttachmentMediaType(attachment.mediaType)
        ? 'user-image'
        : 'user-file',
      attachment,
    };
  });
}

/**
 * An uploaded attachment can outlive its session binding. Only a source on
 * one of this chat's own sessions, as the server builds them (including one a
 * Core continue left, such as an ended session continued for this very send),
 * may be copied to the current session; Core still receives and validates a
 * current-session ref.
 */
export async function prepareCloudChatAttachmentsForTurn(args: {
  chat: OwnedChat;
  attachments: unknown;
  coreBaseUrl: string;
  core?: CoreFacade;
  signal?: AbortSignal;
}): Promise<readonly CoreAttachmentRef[] | undefined> {
  const attachments = parseCloudAttachmentRefs(args.attachments);
  if (attachments === undefined) return undefined;
  const { chat } = args;
  const sourceFor = (sessionId: string, attachmentId: string): string =>
    coreSessionAttachmentContentSource(
      args.coreBaseUrl,
      chat.accountId,
      sessionId,
      attachmentId,
    );
  const needsTransfer = attachments.some(
    (attachment) =>
      attachment.source !==
      sourceFor(chat.coreAgentSessionId, attachment.attachmentId),
  );
  if (!needsTransfer) return attachments;
  const sessions = await chatLineageSessionIds(chat);
  // Authorize every source before any download or upload, including requests
  // mixing one legitimate ref with another chat's ref.
  const scoped = attachments.map((attachment) => {
    const sessionId =
      attachment.source ===
      sourceFor(chat.coreAgentSessionId, attachment.attachmentId)
        ? chat.coreAgentSessionId
        : sessions.find(
            (session) =>
              attachment.source === sourceFor(session, attachment.attachmentId),
          );
    if (sessionId === undefined) throw invalidRefs();
    return { attachment, sessionId };
  });
  const { findCloudChatAttachmentTransfer, saveCloudChatAttachmentTransfer } =
    await import('@/lib/cloud/cloud-chat-attachment-transfers');
  const timeout = AbortSignal.timeout(DEFAULT_REQUEST_BODY_TOTAL_TIMEOUT_MS);
  const signal =
    args.signal === undefined
      ? timeout
      : AbortSignal.any([args.signal, timeout]);
  const core = args.core ?? getCoreFacade();
  const inventories = new Map<string, readonly CoreAttachmentRef[]>();
  const inventoryFor = async (
    sessionId: string,
  ): Promise<readonly CoreAttachmentRef[]> => {
    let inventory = inventories.get(sessionId);
    if (inventory === undefined) {
      inventory = await core.listSessionAttachments(
        chat.accountId,
        sessionId,
        signal,
      );
      inventories.set(sessionId, inventory);
    }
    return inventory;
  };
  const result: CoreAttachmentRef[] = [];
  for (const { attachment, sessionId } of scoped) {
    if (sessionId === chat.coreAgentSessionId) {
      result.push(attachment);
      continue;
    }
    const transferScope = {
      chatExternalId: chat.chatId,
      sourceSessionId: sessionId,
      sourceAttachmentId: attachment.attachmentId,
      targetSessionId: chat.coreAgentSessionId,
    };
    const saved = await findCloudChatAttachmentTransfer(transferScope);
    if (saved !== null) {
      const target = validatedTransferTarget(saved, attachment, (id) =>
        sourceFor(chat.coreAgentSessionId, id),
      );
      const current = await inventoryFor(chat.coreAgentSessionId);
      if (
        !current.some(
          (candidate) =>
            candidate.attachmentId === target.attachmentId &&
            candidate.source === target.source &&
            sameAttachmentMetadata(candidate, target),
        )
      ) {
        throw new CloudChatAttachmentError(404, 'attachment not found');
      }
      result.push(target);
      continue;
    }
    const original = (await inventoryFor(sessionId)).find(
      (candidate) =>
        candidate.attachmentId === attachment.attachmentId &&
        candidate.source === attachment.source &&
        sameAttachmentMetadata(candidate, attachment),
    );
    if (original === undefined) throw invalidRefs();
    const current = await inventoryFor(chat.coreAgentSessionId);
    const release = acquireUpload(chat.userId);
    if (release === null) {
      throw new CloudChatAttachmentError(
        429,
        'too many attachment uploads are in progress',
        undefined,
        1,
      );
    }
    try {
      const response = await core.downloadSessionAttachment(
        chat.accountId,
        sessionId,
        attachment.attachmentId,
        signal,
      );
      const bytes = await readAttachmentBytes(
        response,
        attachment.size,
        signal,
      );
      if (
        bytes.byteLength !== attachment.size ||
        createHash('sha256').update(bytes).digest('hex') !==
          attachment.contentSha256
      ) {
        throw new CloudChatAttachmentError(
          502,
          'agentic-core returned mismatched attachment content',
        );
      }
      const uploaded = await core.uploadSessionAttachment(
        chat.accountId,
        chat.coreAgentSessionId,
        bytes,
        {
          filename: original.filename,
          mediaType: original.mediaType,
          contentSha256: original.contentSha256,
          signal,
        },
      );
      if (
        !sameAttachmentMetadata(uploaded, original) ||
        uploaded.source !==
          sourceFor(chat.coreAgentSessionId, uploaded.attachmentId)
      ) {
        throw new CloudChatAttachmentError(
          502,
          'agentic-core returned mismatched attachment metadata',
        );
      }
      const receipt = await saveCloudChatAttachmentTransfer({
        ...transferScope,
        sourceRef: original,
        targetRef: uploaded,
      });
      const target = validatedTransferTarget(receipt, original, (id) =>
        sourceFor(chat.coreAgentSessionId, id),
      );
      if (target.attachmentId !== uploaded.attachmentId) {
        // Only delete this call's unpublished losing copy. The winning ref and
        // a pre-existing identical attachment are never cleanup candidates.
        try {
          await core.deleteSessionAttachment(
            chat.accountId,
            chat.coreAgentSessionId,
            uploaded.attachmentId,
          );
        } catch (error) {
          logger.warn('cloud attachment losing copy cleanup failed', {
            chatId: chat.chatId,
            attachmentId: uploaded.attachmentId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      inventories.set(chat.coreAgentSessionId, [...current, target]);
      result.push(target);
    } finally {
      release();
    }
  }
  return result;
}

function validatedTransferTarget(
  record: CloudChatAttachmentTransferRecord,
  source: CoreAttachmentRef,
  targetSourceFor: (attachmentId: string) => string,
): CoreAttachmentRef {
  let original: CoreAttachmentRef;
  let target: CoreAttachmentRef;
  try {
    original = parseAttachmentRefShape(record.sourceRef);
    target = parseAttachmentRefShape(record.targetRef);
  } catch {
    throw new CloudChatAttachmentError(
      502,
      'invalid attachment transfer receipt',
    );
  }
  if (
    source.attachmentId !== original.attachmentId ||
    source.source !== original.source ||
    !sameAttachmentMetadata(source, original)
  )
    throw invalidRefs();
  if (
    !sameAttachmentMetadata(original, target) ||
    target.source !== targetSourceFor(target.attachmentId)
  ) {
    throw new CloudChatAttachmentError(
      502,
      'invalid attachment transfer receipt',
    );
  }
  return target;
}

function sameAttachmentMetadata(
  a: CoreAttachmentRef,
  b: CoreAttachmentRef,
): boolean {
  return (
    a.filename === b.filename &&
    a.mediaType === b.mediaType &&
    a.size === b.size &&
    a.contentSha256 === b.contentSha256 &&
    a.storageKind === b.storageKind
  );
}

async function readAttachmentBytes(
  response: Response,
  size: number,
  signal: AbortSignal = AbortSignal.timeout(60_000),
): Promise<Uint8Array<ArrayBuffer>> {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const deadline = Date.now() + 60_000;
  const bytes = new Uint8Array(size);
  let length = 0;
  try {
    for (;;) {
      const chunk = await readChunkWithDeadline(reader, signal, deadline);
      if (chunk.done) break;
      if (chunk.value === undefined) continue;
      if (length + chunk.value.byteLength > size) {
        throw new CloudChatAttachmentError(
          502,
          'agentic-core returned oversized attachment content',
        );
      }
      bytes.set(chunk.value, length);
      length += chunk.value.byteLength;
    }
    return bytes.subarray(0, length);
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function parseAttachmentRefShape(value: unknown): CoreAttachmentRef {
  if (!isRecord(value)) throw invalidRefs();
  if (
    Object.keys(value).some((key) => !attachmentFields.has(key)) ||
    Object.keys(value).length !== attachmentFields.size ||
    typeof value.attachmentId !== 'string' ||
    !isUuid(value.attachmentId) ||
    typeof value.filename !== 'string' ||
    value.filename.length === 0 ||
    cloudAttachmentFilenameByteLength(value.filename) >
      CLOUD_ATTACHMENT_FILENAME_MAX_BYTES ||
    /\p{Cc}/u.test(value.filename) ||
    !isCloudAttachmentMediaType(value.mediaType) ||
    typeof value.size !== 'number' ||
    !Number.isSafeInteger(value.size) ||
    value.size < 0 ||
    value.size > CLOUD_ATTACHMENT_MAX_BYTES ||
    typeof value.contentSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.contentSha256) ||
    value.storageKind !== 'blob' ||
    typeof value.source !== 'string'
  ) {
    throw invalidRefs();
  }
  return {
    attachmentId: value.attachmentId,
    filename: value.filename,
    mediaType: value.mediaType,
    size: value.size,
    contentSha256: value.contentSha256,
    storageKind: 'blob',
    source: value.source,
  };
}

export function normalizedFilename(
  input: string | null,
  mediaType: CloudAttachmentMediaType,
  now: number,
): string {
  const basename = input
    ? path
        .basename(input.replaceAll('\\', '/'))
        .replace(/\p{Cc}/gu, '')
        .trim()
    : '';
  if (basename.length > 0) {
    return truncateCloudAttachmentFilename(basename);
  }
  if (isCloudImageAttachmentMediaType(mediaType)) {
    return `pasted-image-${String(now)}.${imageExtension(mediaType)}`;
  }
  throw new CloudChatAttachmentError(400, 'filename is required');
}

function imageExtension(mediaType: CloudAttachmentMediaType): string {
  if (mediaType === 'image/jpeg') return 'jpg';
  return mediaType.slice('image/'.length);
}

export function acquireUpload(userId: number): (() => void) | null {
  return acquireUserUploadSlot(userId, MAX_CONCURRENT_UPLOADS_PER_USER);
}

function invalidRefs(): CloudChatAttachmentError {
  return new CloudChatAttachmentError(400, 'invalid cloudAttachments');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
