import {
  CORE_ARTIFACT_LIST_ORIGIN_REVISION,
  CoreArtifactListResultSchema,
} from '@canopy/protocol/canopy-core';
import type { CoreDeliverableRef } from '@/lib/agentic-core/types';
import { isUuid } from '@/lib/uuid';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import {
  webCoreUnlessRefused,
  type WebCoreConnection,
} from '@/lib/web-core-client/web-core-connection';
import {
  aborted,
  openArtifactDownloadOverWebCore,
  routeStatus,
} from './web-core-artifacts';

export const DELIVERABLES_DIRECTORY = 'deliverables';
const LOCATOR_PREFIX = `${DELIVERABLES_DIRECTORY}/.by-id/`;
const MAX_PAGES = 20;

/** A saved file as both paths list it; only the route also sends Core's contentPath. */
type DeliverableRow = Omit<CoreDeliverableRef, 'contentPath'>;

export interface CloudDeliverableFile extends DeliverableRow {
  readonly chatId: string;
  readonly relativePath: string;
}

export interface DeliverableLocator {
  readonly chatId: string;
  readonly deliverableId: string;
  readonly filename: string;
}

/**
 * A saved file's content route: the one `worker.artifact.download.open`
 * answers with a connection (CAN-6924), else built here. The bytes stay on it.
 */
export function cloudDeliverableContentPath(
  chatId: string,
  deliverableId: string,
  webCore: WebCoreConnection | null,
  signal?: AbortSignal,
): Promise<string> {
  const route = `/cloud/chats/${encodeURIComponent(chatId)}/deliverables/${encodeURIComponent(deliverableId)}/content`;
  // A connection refused for good builds the route, as before it.
  const served = webCoreUnlessRefused(webCore);
  if (served === null) return Promise.resolve(route);
  return openArtifactDownloadOverWebCore(
    served,
    `deliverable:${deliverableId}`,
    { chatId },
    (status) => new Error(`Saved file request failed (${status}).`),
    signal,
  ).catch((error: unknown) => {
    if (signal?.aborted) throw error;
    // A failed lookup (connecting, dropped) is no answer about the file: the
    // route still serves it, so a saved copy never falls through to a wake.
    return route;
  });
}

export function buildDeliverableLocator(locator: DeliverableLocator): string {
  return `${LOCATOR_PREFIX}${encodeURIComponent(locator.chatId)}/${locator.deliverableId}/${encodeURIComponent(locator.filename)}`;
}

export function parseDeliverableLocator(
  value: string,
): DeliverableLocator | null {
  if (!value.startsWith(LOCATOR_PREFIX) || /\p{Cc}/u.test(value)) return null;
  const segments = value.slice(LOCATOR_PREFIX.length).split('/');
  if (segments.length !== 3 || !isUuid(segments[1])) return null;
  try {
    const chatId = decodeURIComponent(segments[0]);
    const filename = decodeURIComponent(segments[2]);
    if (
      chatId.length === 0 ||
      filename.length === 0 ||
      /\p{Cc}/u.test(chatId) ||
      /\p{Cc}/u.test(filename) ||
      /[\\/]/.test(chatId) ||
      /[\\/]/.test(filename) ||
      chatId === '.' ||
      chatId === '..' ||
      filename === '.' ||
      filename === '..'
    ) {
      return null;
    }
    return { chatId, deliverableId: segments[1], filename };
  } catch {
    return null;
  }
}

export interface FetchChatDeliverableFilesOptions {
  /** Reject incomplete pagination instead of returning accumulated rows. */
  readonly strict?: boolean;
  readonly signal?: AbortSignal;
  /** With the web core client on: list through `core.artifact.list` (CAN-6093). */
  readonly webCore?: WebCoreConnection | null;
}

export async function fetchChatDeliverableFiles(
  chatId: string,
  {
    strict = false,
    signal: callerSignal,
    webCore: connection = null,
  }: FetchChatDeliverableFilesOptions = {},
): Promise<readonly CloudDeliverableFile[]> {
  callerSignal?.throwIfAborted();
  // A connection refused for good lists over the route, as before it.
  const webCore = webCoreUnlessRefused(connection);
  const controller = strict || callerSignal ? new AbortController() : undefined;
  const forwardAbort = () => controller?.abort(callerSignal?.reason);
  callerSignal?.addEventListener('abort', forwardAbort, { once: true });
  // One budget covers all pages, including decoding each response body.
  const timer = strict
    ? setTimeout(() => controller?.abort(), 12_000)
    : undefined;
  const rows: DeliverableRow[] = [];
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  try {
    for (let page = 0; page < MAX_PAGES; page += 1) {
      try {
        controller?.signal.throwIfAborted();
        const parsed = await (webCore === null
          ? readRoutePage(chatId, cursor, controller?.signal)
          : readWebCorePage(webCore, chatId, cursor, controller?.signal));
        controller?.signal.throwIfAborted();
        if (parsed === null) throw new Error('Invalid saved files response.');
        rows.push(...parsed.deliverables);
        if (parsed.nextCursor === null) break;
        if (strict && seenCursors.has(parsed.nextCursor)) {
          throw new Error('Saved files pagination repeated a cursor.');
        }
        if (strict && page === MAX_PAGES - 1) {
          throw new Error('Saved files pagination exceeded its page limit.');
        }
        seenCursors.add(parsed.nextCursor);
        cursor = parsed.nextCursor;
      } catch (error) {
        if (strict || callerSignal?.aborted) throw error;
        break;
      }
    }
    return rows.map((row) => ({
      ...row,
      chatId,
      relativePath: buildDeliverableLocator({
        chatId,
        deliverableId: row.deliverableId,
        filename: row.filename,
      }),
    }));
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    callerSignal?.removeEventListener('abort', forwardAbort);
  }
}

export function compareUtf8(a: string, b: string): number {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return left.length - right.length;
}

interface DeliverablePage {
  readonly deliverables: readonly DeliverableRow[];
  readonly nextCursor: string | null;
}

async function readRoutePage(
  chatId: string,
  cursor: string | undefined,
  signal: AbortSignal | undefined,
): Promise<DeliverablePage | null> {
  const params = new URLSearchParams({ limit: '100' });
  if (cursor !== undefined) params.set('cursor', cursor);
  const response = await fetchBackendUrl(
    `/cloud/chats/${encodeURIComponent(chatId)}/deliverables?${params.toString()}`,
    { cache: 'no-store', ...(signal ? { signal } : {}) },
  );
  if (!response.ok)
    throw new Error(`Saved files request failed (${response.status}).`);
  return parseDeliverablePage(await response.json());
}

/** The chat's deliverables are its `file` artifacts, `dlv:<chatId>:<id>`. */
async function readWebCorePage(
  connection: WebCoreConnection,
  chatId: string,
  cursor: string | undefined,
  signal: AbortSignal | undefined,
): Promise<DeliverablePage | null> {
  const request = connection.invoker.request('core.artifact.list', {
    owner: { kind: 'chat', id: chatId },
    kinds: ['file'],
    states: [],
    cursor: cursor ?? null,
    // shortcut: the web core reads the chat's whole inventory for each page,
    // so its largest page keeps that to 4 reads at the 2000-file bound;
    // upgrade when Core pages artifacts itself (artifacts.ts).
    limit: 500,
    // Revision 3 pages after the last row listed, so a file deleted between
    // pages shifts none; revision 1's offsets would skip one.
    ...((connection.schemaRevision?.('core.artifact.list') ?? 1) >=
    CORE_ARTIFACT_LIST_ORIGIN_REVISION
      ? { revision: CORE_ARTIFACT_LIST_ORIGIN_REVISION }
      : {}),
  });
  const reply = await (signal === undefined
    ? request
    : Promise.race([request, aborted(signal)]));
  if (!reply.ok)
    throw new Error(
      `Saved files request failed (${routeStatus(reply.error)}).`,
    );
  const parsed = CoreArtifactListResultSchema.safeParse(reply.value);
  if (!parsed.success) return null;
  const prefix = `dlv:${chatId}:`;
  const deliverables: DeliverableRow[] = [];
  for (const artifact of parsed.data.artifacts) {
    const deliverableId = artifact.artifactId.slice(prefix.length);
    if (
      artifact.kind !== 'file' ||
      !artifact.artifactId.startsWith(prefix) ||
      !isUuid(deliverableId)
    )
      return null;
    deliverables.push({
      deliverableId,
      filename: artifact.name,
      mediaType: artifact.mediaType,
      sizeBytes: artifact.sizeBytes,
      contentSha256: artifact.sha256,
      createdAt: artifact.createdAt,
    });
  }
  return { deliverables, nextCursor: parsed.data.nextCursor };
}

function parseDeliverablePage(value: unknown): {
  deliverables: CoreDeliverableRef[];
  nextCursor: string | null;
} | null {
  if (!isRecord(value) || !Array.isArray(value.deliverables)) return null;
  if (value.nextCursor !== null && typeof value.nextCursor !== 'string') {
    return null;
  }
  const deliverables: CoreDeliverableRef[] = [];
  for (const raw of value.deliverables) {
    if (!isRecord(raw)) return null;
    const row = parseDeliverable(raw);
    if (row === null) return null;
    deliverables.push(row);
  }
  return { deliverables, nextCursor: value.nextCursor };
}

function parseDeliverable(
  raw: Record<string, unknown>,
): CoreDeliverableRef | null {
  const fields = Object.keys(raw);
  if (
    fields.length !== 7 ||
    fields.some(
      (field) =>
        ![
          'deliverableId',
          'filename',
          'mediaType',
          'sizeBytes',
          'contentSha256',
          'createdAt',
          'contentPath',
        ].includes(field),
    ) ||
    typeof raw.deliverableId !== 'string' ||
    !isUuid(raw.deliverableId) ||
    typeof raw.filename !== 'string' ||
    raw.filename.length === 0 ||
    typeof raw.mediaType !== 'string' ||
    raw.mediaType.length === 0 ||
    typeof raw.sizeBytes !== 'number' ||
    !Number.isSafeInteger(raw.sizeBytes) ||
    raw.sizeBytes < 0 ||
    typeof raw.contentSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(raw.contentSha256) ||
    typeof raw.createdAt !== 'string' ||
    !Number.isFinite(Date.parse(raw.createdAt)) ||
    typeof raw.contentPath !== 'string' ||
    raw.contentPath.length === 0
  ) {
    return null;
  }
  return {
    deliverableId: raw.deliverableId,
    filename: raw.filename,
    mediaType: raw.mediaType,
    sizeBytes: raw.sizeBytes,
    contentSha256: raw.contentSha256,
    createdAt: raw.createdAt,
    contentPath: raw.contentPath,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
