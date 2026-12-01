import {
  SharedArtifactsClientError,
  type SharedArtifactContent,
  type SharedArtifactErrorCode,
  type SharedArtifactPosterImage,
  type SharedArtifactsClient,
} from '@canopy/app-core';
import {
  CanopyErrorPayloadSchema,
  SHARED_ARTIFACT_ERROR_CODES,
  SharedArtifactGetParamsSchema,
  SharedArtifactGetResultSchema,
  SharedArtifactListParamsSchema,
  SharedArtifactListResultSchema,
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
  MAX_SHARED_ARTIFACT_BYTES,
  MAX_SHARED_ARTIFACT_POSTER_BYTES,
  SHARED_ARTIFACT_MEDIA_TYPE_HEADER,
  SHARED_ARTIFACT_POSTER_MEDIA_TYPES,
  SHARED_ARTIFACT_REPORT_PATH,
  sharedArtifactContentPath,
  sharedArtifactPosterPath,
} from '@canopy/protocol/shared-artifacts';
import { z } from 'zod';

/** The operations route (CAN-8018); see `handleSharedArtifactOperation`. */
export const SHARED_ARTIFACT_OPERATIONS_PATH =
  '/api/v1/shared-artifacts/operations';

export type SharedArtifactQueryName =
  | 'core.sharedArtifact.get'
  | 'core.sharedArtifact.list';

export type SharedArtifactInstructionName =
  | 'core.sharedArtifact.updateAudience'
  | 'core.sharedArtifact.setPublic'
  | 'core.sharedArtifact.unshare'
  | 'core.sharedArtifact.report'
  | 'core.sharedArtifact.takedown';

/**
 * The only part of the web adapter that knows URLs. `query` and `instruct`
 * resolve with the operation's raw result and reject with any value whose
 * `payload` is a protocol error payload (as `CanopyClientError` carries);
 * anything else rejects as `unavailable`. The adapter validates params before
 * the call and results after it, so a transport does neither.
 *
 * `reportSignedOut`, when present, files a signed-out viewer's report
 * through `SHARED_ARTIFACT_REPORT_PATH` instead of `core.sharedArtifact.report`.
 * The host decides which transport a viewer uses from the page's viewer
 * state; a signed-in report that answers `unauthenticated` is never resent
 * as anonymous.
 */
export interface WebSharedArtifactsTransport {
  query(name: SharedArtifactQueryName, params: unknown): Promise<unknown>;
  instruct(
    name: SharedArtifactInstructionName,
    params: unknown,
  ): Promise<unknown>;
  reportSignedOut?(body: unknown): Promise<void>;
  fetchContent(
    artifactId: string,
    signal: AbortSignal,
  ): Promise<SharedArtifactContent>;
  /** Present when the host reads posters for gallery tiles (CAN-8231). */
  fetchPoster?(
    artifactId: string,
    signal: AbortSignal,
  ): Promise<SharedArtifactPosterImage>;
}

/** A rejection whose `payload` the adapter reads as a protocol error. */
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

/**
 * `query` and `instruct` over the operations route (CAN-8018), with
 * same-origin credentials, `no-store` and no redirects. A refusal rejects
 * with the response's protocol payload so the adapter keeps its kind and
 * code; a response that is not the route's JSON (a proxy error page)
 * rejects as `unavailable`.
 */
export function createWebSharedArtifactOperations(
  fetchImpl: typeof fetch = fetch,
): Pick<WebSharedArtifactsTransport, 'query' | 'instruct'> {
  const post = async (method: string, params: unknown): Promise<unknown> => {
    let response: Response;
    try {
      response = await fetchImpl(SHARED_ARTIFACT_OPERATIONS_PATH, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method, params }),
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
    if ('error' in parsed.data)
      throw new OperationRouteError(parsed.data.error);
    if (!response.ok) throw clientError('unavailable');
    return parsed.data.result;
  };
  return { query: post, instruct: post };
}

/**
 * A signed-out viewer's report through `SHARED_ARTIFACT_REPORT_PATH`:
 * `202` is success; 404, 413, 429 and 503 map as the content route's do.
 */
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

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

/**
 * Normalizes a transport failure. Only a schema-valid protocol payload keeps
 * its kind; its message is dropped so no server text reaches copy.
 */
export function toSharedArtifactsClientError(
  error: unknown,
): SharedArtifactsClientError {
  if (error instanceof SharedArtifactsClientError) return error;
  if (isAbortError(error)) return clientError('cancelled');
  if (typeof error === 'object' && error !== null && 'payload' in error) {
    const parsed = CanopyErrorPayloadSchema.safeParse(error.payload);
    if (parsed.success)
      return clientError(
        parsed.data.kind,
        sharedArtifactCode(parsed.data.code),
      );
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

/**
 * The web `SharedArtifactsClient` (CAN-8017) over an injected transport.
 * Not mounted on `CloudCanopyClient` or `WEB_CAPABILITIES`: the share page
 * builds its own, and Remote Control stays unavailable. Creation is
 * desktop-only, so `create`, `revise` and `findBySource` are absent.
 */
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
  };
}

function tooLarge(): SharedArtifactsClientError {
  return clientError(
    'failed_precondition',
    SHARED_ARTIFACT_ERROR_CODES.tooLarge,
  );
}

function contentStatusError(status: number): SharedArtifactsClientError {
  // Artifact access never answers permission_denied: no access is not_found.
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

/** Waits for a retry; rejects when `signal` aborts first. */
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

/**
 * The content route answers 429 (a viewer's read cap or a rate limit) and a
 * busy 503 (the pod's read slots or bytes) with `Retry-After`. The client
 * retries those at most twice, waiting what the header asks and never less
 * than the backoff step; a longer ask than the bound, or a 503 without the
 * header (a storage failure), fails at once with the existing error state.
 */
const CONTENT_RETRY_BACKOFF_MS = [1_000, 2_000] as const;
const MAX_CONTENT_RETRY_AFTER_MS = 10_000;
/**
 * Jitter added on top of each wait, up to half of it and at most this, so
 * viewers refused at once don't retry in lockstep (CAN-8220). It only ever
 * lengthens the wait: never sooner than the header asks.
 */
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
  // An HTTP-date already past asks for a negative wait; the backoff step
  // still applies.
  const delayMs = Math.max(askedMs, backoff);
  const jitterMs = Math.min(delayMs / 2, MAX_CONTENT_RETRY_JITTER_MS);
  return delayMs + Math.floor(random() * jitterMs);
}

/**
 * Reads an inert read route's bytes (the content, or a poster) with
 * same-origin credentials, refusing a body over `maxBytes` from
 * `Content-Length` and again while streaming. `no-store` so a refetch after a
 * republish never gets the previous revision from the HTTP cache. Redirects
 * fail: the server streams bytes itself and clients never follow a storage
 * URL (docs/shared-artifacts.md). A 429 or busy 503 is retried as
 * `contentRetryDelayMs` allows (CAN-8014), with jitter (CAN-8220).
 */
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

/** The latest revision through `sharedArtifactContentPath(id)`; see `fetchInertBytes`. */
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

/**
 * The latest revision's poster through `sharedArtifactPosterPath(id)`
 * (CAN-8231), capped at `MAX_SHARED_ARTIFACT_POSTER_BYTES`. A media type
 * header other than PNG or WebP is `unavailable`, so a tile never builds an
 * image from anything else.
 */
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
