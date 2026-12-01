import {
  CLOUD_ATTACHMENT_MAX_BYTES,
  isCloudAttachmentMediaType,
} from '@canopy/protocol/cloud-attachments';
import type { CoreWorkspaceFileRef } from '@/lib/agentic-core/types';
import { parseCoreWorkspaceFile } from '@/lib/cloud/core-wire';
import { saveResponseAsDownload } from '@/lib/cloud/download-sandbox-file';
import { isUuid } from '@/lib/uuid';
import { backendApiUrl, fetchBackendUrl } from '@/lib/backend-api/base';
import { safeFetch } from '@/lib/remote-control/safe-fetch';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import {
  deleteArtifactOverWebCore,
  openArtifactDownloadOverWebCore,
  uploadArtifactOverWebCore,
} from './web-core-artifacts';
export interface CloudWorkspaceFile extends CoreWorkspaceFileRef {
  readonly originChatId: string | null;
}
export type CloudWorkspaceFilesReconcile =
  | 'done'
  | 'partial'
  | 'failed'
  | 'not-needed';
const revisions = new Map<string, number>();
const listeners = new Set<() => void>();
let channel: BroadcastChannel | undefined;
function normalizeWorkspaceId(id: string): string {
  return id.replace(/^cloud:ws:/, '');
}
function notify(id: string): void {
  const key = normalizeWorkspaceId(id);
  revisions.set(key, (revisions.get(key) ?? 0) + 1);
  for (const listener of listeners) listener();
}
function ensureChannel(): BroadcastChannel | undefined {
  if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined')
    return undefined;
  if (channel === undefined) {
    channel = new BroadcastChannel('cloud-workspace-files');
    channel.onmessage = (event: MessageEvent<unknown>): void => {
      if (typeof event.data === 'string') notify(event.data);
    };
  }
  return channel;
}
export function subscribeCloudWorkspaceFilesMutations(
  listener: () => void,
): () => void {
  listeners.add(listener);
  ensureChannel();
  return (): void => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      channel?.close();
      channel = undefined;
    }
  };
}
export function getCloudWorkspaceFilesMutationRevision(
  workspaceLocalId: string,
): number {
  return revisions.get(normalizeWorkspaceId(workspaceLocalId)) ?? 0;
}
export function publishCloudWorkspaceFilesMutation(
  workspaceLocalId: string,
): void {
  notify(workspaceLocalId);
  ensureChannel()?.postMessage(normalizeWorkspaceId(workspaceLocalId));
}
export class CloudWorkspaceFileRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'CloudWorkspaceFileRequestError';
  }
}
function workspaceIdOf(workspaceId: string): string {
  const id = normalizeWorkspaceId(workspaceId);
  if (!isUuid(id))
    throw new CloudWorkspaceFileRequestError(
      400,
      'Invalid workspace identifier',
    );
  return id;
}
function filesUrl(workspaceId: string): string {
  return `/cloud/workspaces/${encodeURIComponent(workspaceIdOf(workspaceId))}/files`;
}
/**
 * FULLY-RESOLVED content URL (unlike the backend-relative `filesUrl` above),
 * because callers hand it to `<img src>` / a viewer as well as to `fetch`. Pass
 * it to `safeFetch` with `credentials: 'include'`, never to `fetchBackendUrl` —
 * that would prefix it twice.
 */
export function cloudWorkspaceFileContentUrl(
  workspaceId: string,
  fileId: string,
  version?: string,
): string {
  if (!isUuid(fileId) || (version !== undefined && !isUuid(version)))
    throw new CloudWorkspaceFileRequestError(400, 'Invalid file identifier');
  return backendApiUrl(
    `${filesUrl(workspaceId)}/${encodeURIComponent(fileId)}/content${version === undefined ? '' : `?version=${encodeURIComponent(version)}`}`,
  );
}
function parseRow(value: unknown): CloudWorkspaceFile {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('originChatId' in value) ||
    (value.originChatId !== null &&
      (typeof value.originChatId !== 'string' || !isUuid(value.originChatId)))
  )
    throw new CloudWorkspaceFileRequestError(
      502,
      'Invalid workspace file response',
    );
  const { originChatId, ...row } = value;
  if (!('contentPath' in row) || typeof row.contentPath !== 'string')
    throw new CloudWorkspaceFileRequestError(
      502,
      'Invalid workspace file response',
    );
  const match =
    /^\/context-accounts\/([^/]+)\/workspaces\/([^/]+)\/files\/[^/]+\/content$/.exec(
      row.contentPath,
    );
  if (match === null)
    throw new CloudWorkspaceFileRequestError(
      502,
      'Invalid workspace file response',
    );
  const parsed = parseCoreWorkspaceFile(row, {
    accountId: decodeURIComponent(match[1]),
    workspaceId: decodeURIComponent(match[2]),
  });
  if (!parsed.ok)
    throw new CloudWorkspaceFileRequestError(
      502,
      'Invalid workspace file response',
    );
  return { ...parsed.value, originChatId };
}
/** The page's error for a route's (or the web core's) refusal status. */
function failure(
  status: number,
  code: string | undefined,
): CloudWorkspaceFileRequestError {
  const message =
    status === 404 || status === 410
      ? 'Saved copy is no longer available.'
      : status === 409
        ? 'This file changed. Refresh before replacing it.'
        : status === 413
          ? 'Workspace storage is full or this file is too large. Retained versions and removed files still use storage.'
          : 'Workspace file request failed.';
  return new CloudWorkspaceFileRequestError(status, message, code);
}
const webCoreFailure = (
  status: number,
  error: { readonly code?: string },
): CloudWorkspaceFileRequestError => failure(status, error.code);
async function checked(response: Response): Promise<Response> {
  if (response.ok) return response;
  const body: unknown = await response.json().catch(() => null);
  const code =
    typeof body === 'object' &&
    body !== null &&
    'code' in body &&
    typeof body.code === 'string'
      ? body.code
      : undefined;
  throw failure(response.status, code);
}
export async function listCloudWorkspaceFiles(args: {
  workspaceId: string;
  signal?: AbortSignal;
}): Promise<{
  items: readonly CloudWorkspaceFile[];
  reconcile: CloudWorkspaceFilesReconcile;
}> {
  const response = await checked(
    await fetchBackendUrl(filesUrl(args.workspaceId), {
      method: 'GET',
      signal: args.signal,
    }),
  );
  const body: unknown = await response.json();
  if (
    typeof body !== 'object' ||
    body === null ||
    !('items' in body) ||
    !Array.isArray(body.items) ||
    !('reconcile' in body) ||
    (body.reconcile !== 'done' &&
      body.reconcile !== 'partial' &&
      body.reconcile !== 'failed' &&
      body.reconcile !== 'not-needed') ||
    Object.keys(body).length !== 2
  )
    throw new CloudWorkspaceFileRequestError(
      502,
      'Invalid workspace file response',
    );
  return { items: body.items.map(parseRow), reconcile: body.reconcile };
}
export async function downloadCloudWorkspaceFile(args: {
  workspaceId: string;
  file: CloudWorkspaceFile;
  signal?: AbortSignal;
  webCore?: WebCoreConnection | null;
}): Promise<void> {
  await downloadCloudWorkspaceFileVersion({
    workspaceId: args.workspaceId,
    fileId: args.file.id,
    versionId: args.file.version.id,
    filename: args.file.name,
    signal: args.signal,
    webCore: args.webCore,
  });
}
/** Over the web core when `webCore` is given (CAN-6108); the route otherwise. */
export async function uploadCloudWorkspaceFile(args: {
  workspaceId: string;
  file: File;
  operationId: string;
  expectedVersionId?: string;
  replaceFileId?: string;
  signal?: AbortSignal;
  webCore?: WebCoreConnection | null;
}): Promise<void> {
  if (args.file.size > CLOUD_ATTACHMENT_MAX_BYTES)
    throw new CloudWorkspaceFileRequestError(413, 'File is too large.');
  if (!isCloudAttachmentMediaType(args.file.type))
    throw new CloudWorkspaceFileRequestError(
      415,
      'File type is not supported.',
    );
  if (
    !isUuid(args.operationId) ||
    (args.replaceFileId !== undefined && !isUuid(args.replaceFileId)) ||
    (args.expectedVersionId !== undefined && !isUuid(args.expectedVersionId))
  )
    throw new CloudWorkspaceFileRequestError(400, 'Invalid file identifier');
  if (args.webCore) {
    await uploadArtifactOverWebCore(
      args.webCore,
      {
        artifactId: `workspace-file:${args.replaceFileId ?? ''}`,
        scope: { workspaceId: workspaceIdOf(args.workspaceId) },
        file: args.file,
        // The page retries a failed upload with its operation id.
        idempotencyKey: args.operationId,
        ...(args.expectedVersionId === undefined
          ? {}
          : { expectedVersionId: args.expectedVersionId }),
        ...(args.signal === undefined ? {} : { signal: args.signal }),
      },
      webCoreFailure,
    );
    publishCloudWorkspaceFilesMutation(args.workspaceId);
    return;
  }
  const query = new URLSearchParams({
    filename: args.file.name,
    mediaType: args.file.type,
    operationId: args.operationId,
  });
  if (args.expectedVersionId !== undefined)
    query.set('expectedVersionId', args.expectedVersionId);
  const suffix =
    args.replaceFileId === undefined
      ? ''
      : `/${encodeURIComponent(args.replaceFileId)}/versions`;
  const response = await checked(
    await fetchBackendUrl(`${filesUrl(args.workspaceId)}${suffix}?${query}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: args.file,
      signal: args.signal,
    }),
  );
  parseRow(await response.json());
  publishCloudWorkspaceFilesMutation(args.workspaceId);
}
/** Over the web core when `webCore` is given (CAN-6108); the route otherwise. */
export async function removeCloudWorkspaceFile(args: {
  workspaceId: string;
  fileId: string;
  webCore?: WebCoreConnection | null;
}): Promise<void> {
  if (!isUuid(args.fileId))
    throw new CloudWorkspaceFileRequestError(400, 'Invalid file identifier');
  if (args.webCore) {
    await deleteArtifactOverWebCore(
      args.webCore,
      `workspace-file:${args.fileId}`,
      { workspaceId: workspaceIdOf(args.workspaceId) },
      webCoreFailure,
    );
    publishCloudWorkspaceFilesMutation(args.workspaceId);
    return;
  }
  await checked(
    await fetchBackendUrl(
      `${filesUrl(args.workspaceId)}/${encodeURIComponent(args.fileId)}`,
      { method: 'DELETE' },
    ),
  );
  publishCloudWorkspaceFilesMutation(args.workspaceId);
}

/** Next inlines this public build-time gate; the server gate still owns access. */
export function workspaceFilesSurfaceEnabled(): boolean {
  return process.env.NEXT_PUBLIC_WORKSPACE_FILES_ENABLED === 'true';
}

/** The version's content route from the web core when `webCore` is given (CAN-6108). */
export async function downloadCloudWorkspaceFileVersion(args: {
  workspaceId: string;
  fileId: string;
  versionId: string;
  filename: string;
  signal?: AbortSignal;
  webCore?: WebCoreConnection | null;
}): Promise<void> {
  // Checks the ids either way, so a bad one is the same 400.
  const url = cloudWorkspaceFileContentUrl(
    args.workspaceId,
    args.fileId,
    args.versionId,
  );
  const response = await checked(
    await safeFetch(
      args.webCore
        ? backendApiUrl(
            `${await openArtifactDownloadOverWebCore(
              args.webCore,
              `workspace-file:${args.fileId}`,
              { workspaceId: workspaceIdOf(args.workspaceId) },
              webCoreFailure,
              args.signal,
            )}?version=${encodeURIComponent(args.versionId)}`,
          )
        : url,
      { method: 'GET', credentials: 'include', signal: args.signal },
    ),
  );
  await saveResponseAsDownload(response, args.filename);
}

const unavailableListeners = new Set<
  (workspaceId: string, fileId: string) => void
>();
export function reportCloudWorkspaceFileUnavailable(
  workspaceId: string,
  fileId: string,
): void {
  for (const listener of unavailableListeners)
    listener(normalizeWorkspaceId(workspaceId), fileId);
}
export function subscribeCloudWorkspaceFileUnavailable(
  listener: (workspaceId: string, fileId: string) => void,
): () => void {
  unavailableListeners.add(listener);
  return (): void => {
    unavailableListeners.delete(listener);
  };
}
