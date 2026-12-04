import {
  CLOUD_ATTACHMENT_FILENAME_MAX_BYTES,
  CLOUD_ATTACHMENT_MAX_BYTES,
  cloudAttachmentFilenameByteLength,
  isCloudAttachmentMediaType,
} from '@canopy/protocol/cloud-attachments';
import {
  CORE_ARTIFACT_LIST_ORIGIN_REVISION,
  CoreArtifactListResultSchema,
} from '@canopy/protocol/canopy-core';
import type { RemoteControlChatCloudAttachmentRef } from '@canopy/protocol/remote-control/shell';
import { saveResponseAsDownload } from '@/lib/cloud/download-sandbox-file';
import { isUuid } from '@/lib/uuid';
import { backendApiUrl, fetchBackendUrl } from '@/lib/backend-api/base';
import { safeFetch } from '@/lib/remote-control/safe-fetch';
import {
  webCoreUnlessRefused,
  type WebCoreConnection,
} from '@/lib/web-core-client/web-core-connection';
import {
  deleteArtifactOverWebCore,
  openArtifactDownloadOverWebCore,
  requestArtifactOverWebCore,
  uploadArtifactOverWebCore,
} from './web-core-artifacts';

const readyAttachmentFields = new Set([
  'attachmentId',
  'filename',
  'mediaType',
  'size',
  'contentSha256',
  'storageKind',
  'source',
]);

const attachmentMutationRevisionByChat = new Map<string, number>();
const attachmentMutationListeners = new Set<() => void>();

/**
 * Shared browser-local invalidation signal for every attachment surface.
 * Composer, New Task, and Activity all call the same mutation helpers below,
 * so a successful mutation advances the affected chat's revision regardless
 * of which surface initiated it.
 */
export function subscribeCloudAttachmentMutations(
  listener: () => void,
): () => void {
  attachmentMutationListeners.add(listener);
  return (): void => {
    attachmentMutationListeners.delete(listener);
  };
}

export function getCloudAttachmentMutationRevision(chatId?: string): number {
  return chatId === undefined
    ? 0
    : (attachmentMutationRevisionByChat.get(chatId) ?? 0);
}

function publishCloudAttachmentMutation(chatId: string): void {
  attachmentMutationRevisionByChat.set(
    chatId,
    getCloudAttachmentMutationRevision(chatId) + 1,
  );
  for (const listener of attachmentMutationListeners) listener();
}

export class CloudAttachmentRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'CloudAttachmentRequestError';
  }
}

/** False when the server refused the file as it is, so sending it again can't succeed. */
export function isRetryableCloudAttachmentError(error: unknown): boolean {
  return !(
    error instanceof CloudAttachmentRequestError &&
    [400, 413, 415].includes(error.status)
  );
}

const attachmentFailure = (
  status: number,
  error: { readonly message: string },
): CloudAttachmentRequestError =>
  new CloudAttachmentRequestError(status, error.message);

/** Over the web core when `webCore` is given (CAN-6108); the route otherwise. */
export async function uploadCloudAttachment(args: {
  chatId: string;
  file: File;
  signal?: AbortSignal;
  webCore?: WebCoreConnection | null;
}): Promise<RemoteControlChatCloudAttachmentRef> {
  if (args.file.size > CLOUD_ATTACHMENT_MAX_BYTES) {
    throw new CloudAttachmentRequestError(413, 'Attachment is too large');
  }
  if (!isCloudAttachmentMediaType(args.file.type)) {
    throw new CloudAttachmentRequestError(
      415,
      'Attachment type is not supported',
    );
  }
  if (
    cloudAttachmentFilenameByteLength(args.file.name) >
    CLOUD_ATTACHMENT_FILENAME_MAX_BYTES
  ) {
    throw new CloudAttachmentRequestError(400, 'Attachment name is too long');
  }
  const body = args.webCore
    ? await uploadOverWebCore(args.webCore, args)
    : await uploadOverRoute(args);
  if (!isReadyCloudAttachment(body)) {
    throw new CloudAttachmentRequestError(
      502,
      'Attachment upload returned an invalid response',
    );
  }
  publishCloudAttachmentMutation(args.chatId);
  return body;
}

async function uploadOverWebCore(
  webCore: WebCoreConnection,
  args: { chatId: string; file: File; signal?: AbortSignal },
): Promise<unknown> {
  const artifact = await uploadArtifactOverWebCore(
    webCore,
    {
      artifactId: 'attachment:',
      scope: { chatId: args.chatId },
      file: args.file,
      idempotencyKey: crypto.randomUUID(),
      ...(args.signal === undefined ? {} : { signal: args.signal }),
    },
    attachmentFailure,
  );
  return {
    attachmentId: artifact.artifactId.slice('attachment:'.length),
    filename: artifact.name,
    mediaType: artifact.mediaType,
    size: artifact.sizeBytes,
    contentSha256: artifact.sha256,
    storageKind: 'blob',
    source: artifact.source,
  };
}

async function uploadOverRoute(args: {
  chatId: string;
  file: File;
  signal?: AbortSignal;
}): Promise<unknown> {
  const query = new URLSearchParams({
    filename: args.file.name,
    mediaType: args.file.type,
  });
  const response = await fetchBackendUrl(
    `/cloud/chats/${encodeURIComponent(args.chatId)}/attachments?${query.toString()}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: args.file,
      signal: args.signal,
    },
  );
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    throw new CloudAttachmentRequestError(
      response.status,
      errorMessage(body) ?? 'Attachment upload failed',
    );
  }
  return body;
}

/**
 * The chat's attachment inventory (REG-2871 C2).
 *
 * Whole-list strict, matching the facade's boundary: a row the browser cannot
 * validate fails the load and shows the retry state rather than silently
 * shortening a list whose only job is to say what is attached.
 */
export async function listCloudAttachments(args: {
  chatId: string;
  signal?: AbortSignal;
}): Promise<readonly RemoteControlChatCloudAttachmentRef[]> {
  const response = await fetchBackendUrl(
    `/cloud/chats/${encodeURIComponent(args.chatId)}/attachments`,
    { method: 'GET', signal: args.signal },
  );
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    throw new CloudAttachmentRequestError(
      response.status,
      errorMessage(body) ?? 'Unable to load attachments',
    );
  }
  if (!isRecord(body) || !Array.isArray(body.attachments)) {
    throw new CloudAttachmentRequestError(
      502,
      'Attachment list returned an invalid response',
    );
  }
  const rows: RemoteControlChatCloudAttachmentRef[] = [];
  for (const row of body.attachments) {
    if (!isReadyCloudAttachment(row)) {
      throw new CloudAttachmentRequestError(
        502,
        'Attachment list returned an invalid response',
      );
    }
    rows.push(row);
  }
  return rows;
}

/** The fields the Attachments section, its count and its preview read. */
export type CloudAttachmentListRow = Pick<
  RemoteControlChatCloudAttachmentRef,
  'attachmentId' | 'filename' | 'mediaType' | 'size'
>;

/**
 * The chat's attachments for the Attachments section and its count: over
 * `core.artifact.list` (the chat as owner, kind attachment) when `webCore` is
 * given (CAN-6924), else the route. Whole-list strict, as the route is. A
 * mention's send ref needs the content source only the route sends, so it
 * keeps `listCloudAttachments`.
 */
export async function listCloudAttachmentRows(args: {
  chatId: string;
  signal?: AbortSignal;
  webCore?: WebCoreConnection | null;
}): Promise<readonly CloudAttachmentListRow[]> {
  // A connection refused for good lists over the route, as before it.
  const webCore = webCoreUnlessRefused(args.webCore ?? null);
  if (webCore === null) return listCloudAttachments(args);
  const prefix = `att:${args.chatId}:`;
  const invalid = () =>
    new CloudAttachmentRequestError(
      502,
      'Attachment list returned an invalid response',
    );
  // Revision 3 pages after the last row listed, so an attachment deleted
  // between pages shifts none; revision 1's offsets would skip one.
  const keyed =
    (webCore.schemaRevision?.('core.artifact.list') ?? 1) >=
    CORE_ARTIFACT_LIST_ORIGIN_REVISION
      ? { revision: CORE_ARTIFACT_LIST_ORIGIN_REVISION }
      : {};
  const rows: CloudAttachmentListRow[] = [];
  let cursor: string | null = null;
  // The route lists a chat's attachments whole; 20 pages of 500 is the bound.
  for (let page = 0; page < 20; page += 1) {
    const listed = CoreArtifactListResultSchema.safeParse(
      await requestArtifactOverWebCore(
        webCore,
        'core.artifact.list',
        {
          owner: { kind: 'chat', id: args.chatId },
          kinds: ['attachment'],
          states: [],
          cursor,
          limit: 500,
          ...keyed,
        },
        attachmentFailure,
        args.signal,
      ),
    );
    if (!listed.success) throw invalid();
    for (const artifact of listed.data.artifacts) {
      const attachmentId = artifact.artifactId.slice(prefix.length);
      if (
        !artifact.artifactId.startsWith(prefix) ||
        !isUuid(attachmentId) ||
        !isCloudAttachmentMediaType(artifact.mediaType)
      )
        throw invalid();
      rows.push({
        attachmentId,
        filename: artifact.name,
        mediaType: artifact.mediaType,
        size: artifact.sizeBytes,
      });
    }
    if (listed.data.nextCursor === null) return rows;
    cursor = listed.data.nextCursor;
  }
  throw invalid();
}

/**
 * Authenticated proxy URL for one attachment's bytes (also usable as an <img>
 * src), FULLY RESOLVED against the backend base. Pass it to `safeFetch` with
 * `credentials: 'include'`, never to `fetchBackendUrl` — that double-prefixes.
 */
export function cloudAttachmentContentUrl(
  chatId: string,
  attachmentId: string,
): string {
  return backendApiUrl(
    `/cloud/chats/${encodeURIComponent(chatId)}/attachments/${encodeURIComponent(attachmentId)}/content`,
  );
}

/**
 * The attachment's content URL, fully resolved like `cloudAttachmentContentUrl`:
 * from `worker.artifact.download.open` when `webCore` is given (CAN-6108).
 */
export async function resolveCloudAttachmentContentUrl(args: {
  chatId: string;
  attachmentId: string;
  signal?: AbortSignal;
  webCore?: WebCoreConnection | null;
}): Promise<string> {
  if (!args.webCore)
    return cloudAttachmentContentUrl(args.chatId, args.attachmentId);
  return backendApiUrl(
    await openArtifactDownloadOverWebCore(
      args.webCore,
      `attachment:${args.attachmentId}`,
      { chatId: args.chatId },
      attachmentFailure,
      args.signal,
    ),
  );
}

/**
 * Saves one attachment to disk through the same authenticated fetch + blob
 * path the sandbox file download uses: the bytes arrive over a request a plain
 * `<a download>` navigation could not make, and the server's
 * `content-disposition` still names the file.
 */
export async function downloadCloudAttachment(args: {
  chatId: string;
  attachmentId: string;
  filename: string;
  signal?: AbortSignal;
  webCore?: WebCoreConnection | null;
}): Promise<void> {
  const response = await safeFetch(
    await resolveCloudAttachmentContentUrl(args),
    { method: 'GET', credentials: 'include', signal: args.signal },
  );
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => null);
    throw new CloudAttachmentRequestError(
      response.status,
      errorMessage(body) ?? 'Attachment download failed',
    );
  }
  await saveResponseAsDownload(response, args.filename);
}

/** Over the web core when `webCore` is given (CAN-6108); the route otherwise. */
export async function deleteCloudAttachment(args: {
  chatId: string;
  attachmentId: string;
  signal?: AbortSignal;
  webCore?: WebCoreConnection | null;
}): Promise<void> {
  if (args.webCore) {
    // As over the route, an attachment already gone counts as deleted.
    await deleteArtifactOverWebCore(
      args.webCore,
      `attachment:${args.attachmentId}`,
      { chatId: args.chatId },
      attachmentFailure,
      args.signal,
    ).catch((error: unknown) => {
      if (
        !(error instanceof CloudAttachmentRequestError && error.status === 404)
      )
        throw error;
    });
    publishCloudAttachmentMutation(args.chatId);
    return;
  }
  const response = await fetchBackendUrl(
    `/cloud/chats/${encodeURIComponent(args.chatId)}/attachments/${encodeURIComponent(args.attachmentId)}`,
    { method: 'DELETE', signal: args.signal },
  );
  if (!response.ok && response.status !== 404) {
    const body: unknown = await response.json().catch(() => null);
    throw new CloudAttachmentRequestError(
      response.status,
      errorMessage(body) ?? 'Attachment deletion failed',
    );
  }
  publishCloudAttachmentMutation(args.chatId);
}

function errorMessage(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  return typeof value.error === 'string' ? value.error : undefined;
}

export function isReadyCloudAttachment(
  value: unknown,
): value is RemoteControlChatCloudAttachmentRef {
  if (!isRecord(value)) return false;
  return (
    Object.keys(value).length === readyAttachmentFields.size &&
    Object.keys(value).every((key) => readyAttachmentFields.has(key)) &&
    typeof value.attachmentId === 'string' &&
    isUuid(value.attachmentId) &&
    typeof value.filename === 'string' &&
    value.filename.length > 0 &&
    cloudAttachmentFilenameByteLength(value.filename) <=
      CLOUD_ATTACHMENT_FILENAME_MAX_BYTES &&
    !/\p{Cc}/u.test(value.filename) &&
    isCloudAttachmentMediaType(value.mediaType) &&
    typeof value.size === 'number' &&
    Number.isSafeInteger(value.size) &&
    value.size >= 0 &&
    value.size <= CLOUD_ATTACHMENT_MAX_BYTES &&
    typeof value.contentSha256 === 'string' &&
    /^[a-f0-9]{64}$/.test(value.contentSha256) &&
    value.storageKind === 'blob' &&
    typeof value.source === 'string' &&
    isHttpUrl(value.source)
  );
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
