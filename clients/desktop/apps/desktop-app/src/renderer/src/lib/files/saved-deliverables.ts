import { CoreCoworkRequestError } from '@canopy/app-state/core-cowork';
import {
  CoreArtifactListResultSchema,
  CoreChatListResultSchema,
  WORKER_ARTIFACT_DOWNLOAD_CHUNK_MAX_BYTES,
  WORKER_FILESYSTEM_FILE_READ_MAX_BYTES,
  WorkerArtifactDownloadReadResultSchema,
  type WorkerArtifactDownloadReadResult,
  type WorkerFilesystemFileReadResult,
} from '@canopy/protocol/canopy-core';
import type { CanopyCoreRelayApi } from '../../../../shared/canopy-core-relay';
import { webCoreLocalId, type WebCoreFileLocation } from '../chat-authority';

async function requestWebCore<Result>(
  relay: CanopyCoreRelayApi,
  method: string,
  params: Record<string, unknown>,
  schema: { parse(value: unknown): Result },
): Promise<Result> {
  const reply = await relay.invoke({
    kind: 'request',
    method,
    params,
    authority: 'web-core',
  });
  if (!reply.ok) throw new CoreCoworkRequestError(reply.error);
  return schema.parse(reply.value);
}

const DELIVERABLE_PATH = /^deliverables\/[^/]+\/([^/]+)$/;

export function cloudDeliverableName(relativePath: string): string | null {
  return DELIVERABLE_PATH.exec(relativePath)?.[1] ?? null;
}

const DELIVERABLE_LINK =
  /^(?:\.\/|\/vercel\/sandbox\/workspace\/)?(deliverables\/[^/]+\/[^/]+)$/;

export function deliverableLinkPath(href: string): string | null {
  let path: string;
  try {
    path = decodeURIComponent(href.trim().split(/[?#]/, 1)[0] ?? '');
  } catch (error) {
    if (!(error instanceof URIError)) throw error;
    return null;
  }
  if (path.includes('\\') || path.split('/').some((part) => part === '..'))
    return null;
  return DELIVERABLE_LINK.exec(path)?.[1] ?? null;
}

export interface CloudTaskScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

export interface SavedDeliverable {
  readonly chatId: string;
  readonly id: string;
}

const CHAT_LIST_PAGES = 10;
type ChatList = ReturnType<typeof CoreChatListResultSchema.parse>;
type ArtifactList = ReturnType<typeof CoreArtifactListResultSchema.parse>;
const ARTIFACT_LIST_PAGES = 20;

async function taskChatIds(
  relay: CanopyCoreRelayApi,
  pathChatId: string,
  scope: CloudTaskScope | undefined,
): Promise<readonly string[]> {
  const workspaceId =
    scope === undefined ? null : webCoreLocalId(scope.projectId);
  const worktreeId =
    scope === undefined ? null : webCoreLocalId(scope.worktreeId);
  if (workspaceId === null || worktreeId === null) return [pathChatId];
  const ids = [pathChatId];
  let cursor: string | null = null;
  for (let page = 0; page < CHAT_LIST_PAGES; page += 1) {
    const listed: ChatList = await requestWebCore(
      relay,
      'core.chat.list',
      {
        scope: { workspaceId, worktreeId },
        ...(cursor === null ? {} : { cursor }),
      },
      CoreChatListResultSchema,
    );
    for (const item of listed.items)
      if (item.state !== 'archived' && !ids.includes(item.chatId))
        ids.push(item.chatId);
    cursor = listed.nextCursor;
    if (cursor === null) break;
  }
  return ids;
}

export async function savedDeliverable(
  relay: CanopyCoreRelayApi,
  pathChatId: string,
  name: string,
  scope?: CloudTaskScope,
): Promise<SavedDeliverable | 'ambiguous' | null> {
  const matches: SavedDeliverable[] = [];
  for (const chatId of await taskChatIds(relay, pathChatId, scope)) {
    const prefix = `dlv:${chatId}:`;
    let cursor: string | null = null;
    for (let page = 0; ; page += 1) {
      if (page === ARTIFACT_LIST_PAGES) return null;
      const listed: ArtifactList = await requestWebCore(
        relay,
        'core.artifact.list',
        {
          owner: { kind: 'chat', id: chatId },
          kinds: ['file'],
          states: ['available'],
          cursor,
          limit: 500,
        },
        CoreArtifactListResultSchema,
      );
      for (const artifact of listed.artifacts)
        if (artifact.artifactId.startsWith(prefix) && artifact.name === name)
          matches.push({
            chatId,
            id: artifact.artifactId.slice(prefix.length),
          });
      cursor = listed.nextCursor;
      if (cursor === null) break;
    }
  }
  if (matches.length > 1) return 'ambiguous';
  return matches[0] ?? null;
}

export function wholeUtf8Prefix(bytes: Uint8Array): Uint8Array {
  const last = Math.min(4, bytes.byteLength);
  for (let back = 1; back <= last; back += 1) {
    const byte = bytes[bytes.byteLength - back] ?? 0;
    if ((byte & 0xc0) !== 0x80) {
      const size = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
      return size > back ? bytes.subarray(0, bytes.byteLength - back) : bytes;
    }
  }
  return bytes;
}

export const AMBIGUOUS_DELIVERABLE = 'deliverable_ambiguous';

export function ambiguousDeliverableMessage(
  name: string,
  action: 'open' | 'download',
): string {
  return action === 'open'
    ? `More than one chat in this task saved ${name}. Send a message in the task to wake it, then open the file from its folder.`
    : `More than one chat in this task saved ${name}. Download it from its chat on the web.`;
}

export function ambiguousDeliverable(
  name: string,
  action: 'open' | 'download',
): CoreCoworkRequestError {
  return new CoreCoworkRequestError({
    kind: 'failed_precondition',
    message: ambiguousDeliverableMessage(name, action),
    details: { reason: AMBIGUOUS_DELIVERABLE },
    retry: { kind: 'never' },
  });
}

export function isAmbiguousDeliverable(error: unknown): boolean {
  return (
    error instanceof CoreCoworkRequestError &&
    typeof error.payload.details === 'object' &&
    error.payload.details !== null &&
    Reflect.get(error.payload.details, 'reason') === AMBIGUOUS_DELIVERABLE
  );
}

export function isSandboxSleeping(details: unknown): boolean {
  return (
    typeof details === 'object' &&
    details !== null &&
    Reflect.get(details, 'reason') === 'sandbox_sleeping'
  );
}

export async function readSavedDeliverable(
  relay: CanopyCoreRelayApi,
  location: WebCoreFileLocation,
  scope?: CloudTaskScope,
): Promise<WorkerFilesystemFileReadResult | null> {
  const name = cloudDeliverableName(location.relativePath);
  if (name === null) return null;
  const saved = await savedDeliverable(relay, location.chatId, name, scope);
  if (saved === 'ambiguous') throw ambiguousDeliverable(name, 'open');
  if (saved === null) return null;
  const { id } = saved;
  const ranges: Uint8Array[] = [];
  let read = 0;
  let sizeBytes = 0;
  for (let offset: number | null = 0; offset !== null;) {
    const range: WorkerArtifactDownloadReadResult = await requestWebCore(
      relay,
      'worker.artifact.download.read',
      {
        artifactId: `deliverable:${id}`,
        scope: { chatId: saved.chatId },
        offset,
        length: Math.min(
          WORKER_ARTIFACT_DOWNLOAD_CHUNK_MAX_BYTES,
          WORKER_FILESYSTEM_FILE_READ_MAX_BYTES - read,
        ),
      },
      WorkerArtifactDownloadReadResultSchema,
    );
    const bytes = Uint8Array.from(atob(range.data), (char) =>
      char.charCodeAt(0),
    );
    ranges.push(bytes);
    read += bytes.byteLength;
    sizeBytes = range.sizeBytes;
    offset =
      range.nextOffset !== null && read < WORKER_FILESYSTEM_FILE_READ_MAX_BYTES
        ? range.nextOffset
        : null;
  }
  const all = new Uint8Array(read);
  let at = 0;
  for (const bytes of ranges) {
    all.set(bytes, at);
    at += bytes.byteLength;
  }
  const text = read < sizeBytes ? wholeUtf8Prefix(all) : all;
  let content: string;
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(text);
  } catch (error) {
    if (
      typeof error !== 'object' ||
      error === null ||
      Reflect.get(error, 'name') !== 'TypeError'
    )
      throw error;
    return null;
  }
  return {
    fileRootId: location.fileRootId,
    relativePath: location.relativePath,
    name,
    contentKind: name.toLowerCase().endsWith('.md') ? 'markdown' : 'text',
    encoding: 'utf8',
    content,
    sizeBytes,
    returnedBytes: text.byteLength,
    truncated: read < sizeBytes,
    modifiedAt: new Date(0).toISOString(),
    version: `deliverable:${id}`,
  };
}
