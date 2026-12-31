import {
  SharedArtifactsClientError,
  type LiveArtifactRefusal,
  type LiveArtifactsClient,
  type SharedArtifactContent,
  type SharedArtifactErrorCode,
  type SharedArtifactPeopleClient,
  type SharedArtifactPosterImage,
  type SharedArtifactsClient,
} from '@canopy/app-core';
import {
  AnySharedArtifactGetResultSchema,
  AnySharedArtifactListResultSchema,
  AnySharedArtifactSchema,
  CanopyErrorPayloadSchema,
  LIVE_ARTIFACT_ERROR_CODES,
  LiveArtifactViewerCodeParamsSchema,
  LiveArtifactViewerCodeResultSchema,
  SHARED_ARTIFACT_ERROR_CODES,
  SharedArtifactGetParamsSchema,
  SharedArtifactGetResultSchema,
  SharedArtifactListParamsSchema,
  SharedArtifactListResultSchema,
  SharedArtifactPeopleAddParamsSchema,
  SharedArtifactPeopleAddResultSchema,
  SharedArtifactPeopleListParamsSchema,
  SharedArtifactPeopleRemoveParamsSchema,
  SharedArtifactPeopleRemoveResultSchema,
  SharedArtifactPeopleSchema,
  SharedArtifactRenameParamsSchema,
  SharedArtifactReportParamsSchema,
  SharedArtifactReportResultSchema,
  SharedArtifactSchema,
  SharedArtifactReportBodySchema,
  SharedArtifactSetPublicParamsSchema,
  SharedArtifactTakedownParamsSchema,
  SharedArtifactUnshareParamsSchema,
  SharedArtifactUnshareResultSchema,
  SharedArtifactUpdateAudienceParamsSchema,
  type CanopyErrorKind,
} from '@canopy/protocol/canopy-core';
import {
  LIVE_ARTIFACT_VIEWER_CODE_PATH,
  MAX_SHARED_ARTIFACT_BYTES,
  MAX_SHARED_ARTIFACT_POSTER_BYTES,
  SHARED_ARTIFACT_MEDIA_TYPE_HEADER,
  SHARED_ARTIFACT_POSTER_MEDIA_TYPES,
  SHARED_ARTIFACT_REPORT_PATH,
  sharedArtifactContentPath,
  sharedArtifactPosterPath,
} from '@canopy/protocol/shared-artifacts';
import { z } from 'zod';

export const SHARED_ARTIFACT_OPERATIONS_PATH =
  '/api/v1/shared-artifacts/operations';

export type SharedArtifactQueryName =
  | 'core.sharedArtifact.get'
  | 'core.sharedArtifact.list'
  | 'core.sharedArtifact.viewer.list';

export type SharedArtifactInstructionName =
  | 'core.sharedArtifact.updateAudience'
  | 'core.sharedArtifact.setPublic'
  | 'core.sharedArtifact.rename'
  | 'core.sharedArtifact.unshare'
  | 'core.sharedArtifact.report'
  | 'core.sharedArtifact.takedown'
  | 'core.sharedArtifact.live.viewerCode'
  | 'core.sharedArtifact.viewer.add'
  | 'core.sharedArtifact.viewer.remove';

export interface WebSharedArtifactsTransport {
  query(name: SharedArtifactQueryName, params: unknown): Promise<unknown>;
  instruct(
    name: SharedArtifactInstructionName,
    params: unknown,
  ): Promise<unknown>;
  reportSignedOut?(body: unknown): Promise<void>;
  viewerCodeSignedOut?(body: unknown): Promise<unknown>;
  fetchContent(
    artifactId: string,
    signal: AbortSignal,
  ): Promise<SharedArtifactContent>;
  fetchPoster?(
    artifactId: string,
    signal: AbortSignal,
  ): Promise<SharedArtifactPosterImage>;
}

class OperationRouteError extends Error {
  public constructor(public readonly payload: unknown) {
    super('Shared artifact operation failed.');
    this.name = 'OperationRouteError';
  }
}

const OperationRouteResponseSchema = z.union([
  z.strictObject({ result: z.unknown() }),
  z.strictObject({ error: z.unknown() }),
]);

export function createWebSharedArtifactOperations(
  fetchImpl: typeof fetch = fetch,
): Pick<WebSharedArtifactsTransport, 'query' | 'instruct'> {
  const post = (method: string, params: unknown): Promise<unknown> =>
    postEnvelope(
      SHARED_ARTIFACT_OPERATIONS_PATH,
      { method, params },
      fetchImpl,
    );
  return { query: post, instruct: post };
}

export function postSignedOutLiveArtifactViewerCode(
  body: unknown,
  fetchImpl: typeof fetch = fetch,
): Promise<unknown> {
  return postEnvelope(LIVE_ARTIFACT_VIEWER_CODE_PATH, body, fetchImpl);
}

async function postEnvelope(
  path: string,
  body: unknown,
  fetchImpl: typeof fetch,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchImpl(path, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (error) {
    throw isAbortError(error)
      ? clientError('cancelled')
      : clientError('unavailable');
  }
  let raw: unknown;
  try {
    raw = await response.json();
  } catch {
    throw clientError('unavailable');
  }
  const parsed = OperationRouteResponseSchema.safeParse(raw);
  if (!parsed.success) throw clientError('unavailable');
  if ('error' in parsed.data) throw new OperationRouteError(parsed.data.error);
  if (!response.ok) throw clientError('unavailable');
  return parsed.data.result;
}

export async function postSignedOutSharedArtifactReport(
  body: unknown,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  let response: Response;
  try {
    response = await fetchImpl(SHARED_ARTIFACT_REPORT_PATH, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (error) {
    throw isAbortError(error)
      ? clientError('cancelled')
      : clientError('unavailable');
  }
  await response.body?.cancel().catch(() => undefined);
  if (response.status === 202) return;
  throw contentStatusError(response.status);
}

const SHARED_ARTIFACT_CODES: readonly SharedArtifactErrorCode[] = Object.values(
  SHARED_ARTIFACT_ERROR_CODES,
);

function sharedArtifactCode(
  code: string | undefined,
): SharedArtifactErrorCode | undefined {
  return SHARED_ARTIFACT_CODES.find((candidate) => candidate === code);
}

function clientError(
  kind: CanopyErrorKind,
  code?: SharedArtifactErrorCode,
): SharedArtifactsClientError {
  return new SharedArtifactsClientError(code ? { kind, code } : { kind });
}

function liveRefusal(
  code: string | undefined,
): LiveArtifactRefusal | undefined {
  switch (code) {
    case LIVE_ARTIFACT_ERROR_CODES.disabled:
      return 'disabled';
    case LIVE_ARTIFACT_ERROR_CODES.tooMany:
      return 'tooMany';
    case LIVE_ARTIFACT_ERROR_CODES.notConnected:
      return 'notConnected';
    case LIVE_ARTIFACT_ERROR_CODES.portInUse:
      return 'portInUse';
    default:
      return undefined;
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

export function toSharedArtifactsClientError(
  error: unknown,
): SharedArtifactsClientError {
  if (error instanceof SharedArtifactsClientError) return error;
  if (isAbortError(error)) return clientError('cancelled');
  if (typeof error === 'object' && error !== null && 'payload' in error) {
    const parsed = CanopyErrorPayloadSchema.safeParse(error.payload);
    if (parsed.success) {
      const live = liveRefusal(parsed.data.code);
      if (live !== undefined)
        return new SharedArtifactsClientError({ kind: parsed.data.kind, live });
      return clientError(
        parsed.data.kind,
        sharedArtifactCode(parsed.data.code),
      );
    }
  }
  return clientError('unavailable');
}

function parseParams<T>(schema: z.ZodType<T>, params: unknown): T {
  const parsed = schema.safeParse(params);
  if (!parsed.success) throw clientError('invalid_argument');
  return parsed.data;
}

async function call<T>(
  run: () => Promise<unknown>,
  result: z.ZodType<T>,
): Promise<T> {
  let raw: unknown;
  try {
    raw = await run();
  } catch (error) {
    throw toSharedArtifactsClientError(error);
  }
  const parsed = result.safeParse(raw);
  if (!parsed.success) throw clientError('unavailable');
  return parsed.data;
}

const ArtifactResultSchema = z.strictObject({ artifact: SharedArtifactSchema });
const AnyArtifactResultSchema = z.strictObject({
  artifact: AnySharedArtifactSchema,
});

function createWebLiveArtifactsClient(
  transport: WebSharedArtifactsTransport,
): LiveArtifactsClient {
  return {
    get: async (artifactId) => {
      const params = parseParams(SharedArtifactGetParamsSchema, {
        artifactId,
        includeLive: true,
      });
      const { artifact } = await call(
        () => transport.query('core.sharedArtifact.get', params),
        AnySharedArtifactGetResultSchema,
      );
      return artifact;
    },
    list: async (input) => {
      const params = parseParams(SharedArtifactListParamsSchema, {
        ...input,
        includeLive: true,
      });
      return call(
        () => transport.query('core.sharedArtifact.list', params),
        AnySharedArtifactListResultSchema,
      );
    },
    updateAudience: async ({ artifactId, audience, idempotencyKey }) => {
      const params = parseParams(SharedArtifactUpdateAudienceParamsSchema, {
        artifactId,
        audience,
        includeLive: true,
        _meta: { idempotencyKey },
      });
      const { artifact } = await call(
        () => transport.instruct('core.sharedArtifact.updateAudience', params),
        AnyArtifactResultSchema,
      );
      return artifact;
    },
    setPublic: async (input) => {
      const params = parseParams(SharedArtifactSetPublicParamsSchema, {
        artifactId: input.artifactId,
        public: input.public,
        includeLive: true,
        _meta: { idempotencyKey: input.idempotencyKey },
      });
      const { artifact } = await call(
        () => transport.instruct('core.sharedArtifact.setPublic', params),
        AnyArtifactResultSchema,
      );
      return artifact;
    },
    takedown: async ({ artifactId, action, idempotencyKey }) => {
      const params = parseParams(SharedArtifactTakedownParamsSchema, {
        artifactId,
        action,
        includeLive: true,
        _meta: { idempotencyKey },
      });
      const { artifact } = await call(
        () => transport.instruct('core.sharedArtifact.takedown', params),
        AnyArtifactResultSchema,
      );
      return artifact;
    },
    viewerCode: async (artifactId) => {
      const params = parseParams(LiveArtifactViewerCodeParamsSchema, {
        artifactId,
      });
      const { viewerCodeSignedOut } = transport;
      const { handoff } = await call(
        () =>
          viewerCodeSignedOut === undefined
            ? transport.instruct('core.sharedArtifact.live.viewerCode', params)
            : viewerCodeSignedOut(params),
        LiveArtifactViewerCodeResultSchema,
      );
      return handoff;
    },
  };
}

function createWebSharedArtifactPeopleClient(
  transport: WebSharedArtifactsTransport,
): SharedArtifactPeopleClient {
  return {
    list: async (artifactId) => {
      const params = parseParams(SharedArtifactPeopleListParamsSchema, {
        artifactId,
      });
      return call(
        () => transport.query('core.sharedArtifact.viewer.list', params),
        SharedArtifactPeopleSchema,
      );
    },
    add: async ({ artifactId, emails }) => {
      const params = parseParams(SharedArtifactPeopleAddParamsSchema, {
        artifactId,
        emails,
      });
      return call(
        () => transport.instruct('core.sharedArtifact.viewer.add', params),
        SharedArtifactPeopleAddResultSchema,
      );
    },
    remove: async ({ artifactId, personId }) => {
      const params = parseParams(SharedArtifactPeopleRemoveParamsSchema, {
        artifactId,
        personId,
      });
      return call(
        () => transport.instruct('core.sharedArtifact.viewer.remove', params),
        SharedArtifactPeopleRemoveResultSchema,
      );
    },
  };
}

export function createWebSharedArtifactsClient(
  transport: WebSharedArtifactsTransport,
): SharedArtifactsClient {
  return {
    get: async (artifactId) => {
      const params = parseParams(SharedArtifactGetParamsSchema, {
        artifactId,
      });
      return call(
        () => transport.query('core.sharedArtifact.get', params),
        SharedArtifactGetResultSchema,
      );
    },
    list: async (input) => {
      const params = parseParams(SharedArtifactListParamsSchema, input);
      return call(
        () => transport.query('core.sharedArtifact.list', params),
        SharedArtifactListResultSchema,
      );
    },
    updateAudience: async ({ artifactId, audience, idempotencyKey }) => {
      const params = parseParams(SharedArtifactUpdateAudienceParamsSchema, {
        artifactId,
        audience,
        _meta: { idempotencyKey },
      });
      const { artifact } = await call(
        () => transport.instruct('core.sharedArtifact.updateAudience', params),
        ArtifactResultSchema,
      );
      return artifact;
    },
    setPublic: async (input) => {
      const params = parseParams(SharedArtifactSetPublicParamsSchema, {
        artifactId: input.artifactId,
        public: input.public,
        _meta: { idempotencyKey: input.idempotencyKey },
      });
      const { artifact } = await call(
        () => transport.instruct('core.sharedArtifact.setPublic', params),
        ArtifactResultSchema,
      );
      return artifact;
    },
    rename: async ({ artifactId, title, idempotencyKey }) => {
      const params = parseParams(SharedArtifactRenameParamsSchema, {
        artifactId,
        title,
        _meta: { idempotencyKey },
      });
      const { artifact } = await call(
        () => transport.instruct('core.sharedArtifact.rename', params),
        AnyArtifactResultSchema,
      );
      return artifact;
    },
    unshare: async ({ artifactId, idempotencyKey }) => {
      const params = parseParams(SharedArtifactUnshareParamsSchema, {
        artifactId,
        _meta: { idempotencyKey },
      });
      return call(
        () => transport.instruct('core.sharedArtifact.unshare', params),
        SharedArtifactUnshareResultSchema,
      );
    },
    report: async ({ artifactId, reason, detail, idempotencyKey }) => {
      const { reportSignedOut } = transport;
      if (reportSignedOut !== undefined) {
        const body = parseParams(SharedArtifactReportBodySchema, {
          artifactId,
          reason,
          ...(detail === undefined ? {} : { detail }),
        });
        try {
          await reportSignedOut(body);
        } catch (error) {
          throw toSharedArtifactsClientError(error);
        }
        return;
      }
      const params = parseParams(SharedArtifactReportParamsSchema, {
        artifactId,
        reason,
        ...(detail === undefined ? {} : { detail }),
        _meta: { idempotencyKey },
      });
      await call(
        () => transport.instruct('core.sharedArtifact.report', params),
        SharedArtifactReportResultSchema,
      );
    },
    takedown: async ({ artifactId, action, idempotencyKey }) => {
      const params = parseParams(SharedArtifactTakedownParamsSchema, {
        artifactId,
        action,
        _meta: { idempotencyKey },
      });
      const { artifact } = await call(
        () => transport.instruct('core.sharedArtifact.takedown', params),
        ArtifactResultSchema,
      );
      return artifact;
    },
    readContent: async (artifactId, signal) => {
      parseParams(SharedArtifactGetParamsSchema, { artifactId });
      try {
        return await transport.fetchContent(artifactId, signal);
      } catch (error) {
        throw toSharedArtifactsClientError(error);
      }
    },
    ...(transport.fetchPoster === undefined
      ? {}
      : {
          readPoster: async (artifactId: string, signal: AbortSignal) => {
            parseParams(SharedArtifactGetParamsSchema, { artifactId });
            const fetchPoster = transport.fetchPoster;
            if (fetchPoster === undefined)
              throw clientError('capability_unavailable');
            try {
              return await fetchPoster(artifactId, signal);
            } catch (error) {
              throw toSharedArtifactsClientError(error);
            }
          },
        }),
    live: createWebLiveArtifactsClient(transport),
    people: createWebSharedArtifactPeopleClient(transport),
  };
}

function tooLarge(): SharedArtifactsClientError {
  return clientError(
    'failed_precondition',
    SHARED_ARTIFACT_ERROR_CODES.tooLarge,
  );
}

function contentStatusError(status: number): SharedArtifactsClientError {
  if (status === 401) return clientError('unauthenticated');
  if (status === 404) return clientError('not_found');
  if (status === 413) return tooLarge();
  if (status === 429) return clientError('resource_exhausted');
  return clientError('unavailable');
}

async function readCapped(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Uint8Array> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

type SharedArtifactRetryWait = (
  ms: number,
  signal: AbortSignal,
) => Promise<void>;

const waitForRetry: SharedArtifactRetryWait = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });

const CONTENT_RETRY_BACKOFF_MS = [1_000, 2_000] as const;
const MAX_CONTENT_RETRY_AFTER_MS = 10_000;
const MAX_CONTENT_RETRY_JITTER_MS = 1_000;

function contentRetryDelayMs(
  response: Response,
  attempt: number,
  random: () => number,
): number | null {
  if (response.status !== 429 && response.status !== 503) return null;
  const backoff = CONTENT_RETRY_BACKOFF_MS[attempt];
  if (backoff === undefined) return null;
  const header = response.headers.get('retry-after')?.trim();
  if (header === undefined || header === '') return null;
  const askedMs = /^\d+$/.test(header)
    ? Number(header) * 1000
    : Date.parse(header) - Date.now();
  if (!Number.isFinite(askedMs) || askedMs > MAX_CONTENT_RETRY_AFTER_MS)
    return null;
  const delayMs = Math.max(askedMs, backoff);
  const jitterMs = Math.min(delayMs / 2, MAX_CONTENT_RETRY_JITTER_MS);
  return delayMs + Math.floor(random() * jitterMs);
}

async function fetchInertBytes(
  path: string,
  maxBytes: number,
  signal: AbortSignal,
  fetchImpl: typeof fetch,
  wait: SharedArtifactRetryWait,
  random: () => number,
): Promise<SharedArtifactContent> {
  let response: Response;
  for (let attempt = 0; ; attempt += 1) {
    try {
      response = await fetchImpl(path, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        signal,
      });
    } catch (error) {
      throw signal.aborted || isAbortError(error)
        ? clientError('cancelled')
        : clientError('unavailable');
    }
    const delayMs = contentRetryDelayMs(response, attempt, random);
    if (delayMs === null) break;
    await response.body?.cancel().catch(() => undefined);
    try {
      await wait(delayMs, signal);
    } catch {
      throw clientError(signal.aborted ? 'cancelled' : 'unavailable');
    }
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw contentStatusError(response.status);
  }
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw tooLarge();
  }
  let bytes: Uint8Array;
  try {
    if (response.body) {
      bytes = await readCapped(response.body, maxBytes);
    } else {
      bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > maxBytes) throw tooLarge();
    }
  } catch (error) {
    if (error instanceof SharedArtifactsClientError) throw error;
    throw signal.aborted || isAbortError(error)
      ? clientError('cancelled')
      : clientError('unavailable');
  }
  return {
    bytes,
    mediaType: response.headers.get(SHARED_ARTIFACT_MEDIA_TYPE_HEADER),
  };
}

export function fetchSharedArtifactContent(
  artifactId: string,
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
  wait: SharedArtifactRetryWait = waitForRetry,
  random: () => number = Math.random,
): Promise<SharedArtifactContent> {
  return fetchInertBytes(
    sharedArtifactContentPath(artifactId),
    MAX_SHARED_ARTIFACT_BYTES,
    signal,
    fetchImpl,
    wait,
    random,
  );
}

const POSTER_MEDIA_TYPES: ReadonlySet<string> = new Set(
  SHARED_ARTIFACT_POSTER_MEDIA_TYPES,
);

function isPosterMediaType(
  value: string | null,
): value is SharedArtifactPosterImage['mediaType'] {
  return value !== null && POSTER_MEDIA_TYPES.has(value);
}

export async function fetchSharedArtifactPoster(
  artifactId: string,
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
  wait: SharedArtifactRetryWait = waitForRetry,
  random: () => number = Math.random,
): Promise<SharedArtifactPosterImage> {
  const { bytes, mediaType } = await fetchInertBytes(
    sharedArtifactPosterPath(artifactId),
    MAX_SHARED_ARTIFACT_POSTER_BYTES,
    signal,
    fetchImpl,
    wait,
    random,
  );
  if (!isPosterMediaType(mediaType)) throw clientError('unavailable');
  return { bytes, mediaType };
}
