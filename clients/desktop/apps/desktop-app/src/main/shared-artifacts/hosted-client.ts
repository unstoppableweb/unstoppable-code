import { z } from 'zod';
import {
  CanopyErrorPayloadSchema,
  SHARED_ARTIFACT_ERROR_CODES,
  SharedArtifactCommitParamsSchema,
  SharedArtifactGetParamsSchema,
  SharedArtifactGetResultSchema,
  SharedArtifactGrantCreateParamsSchema,
  SharedArtifactGrantResultSchema,
  SharedArtifactGrantRevokeParamsSchema,
  SharedArtifactListParamsSchema,
  SharedArtifactListResultSchema,
  SharedArtifactRepublishParamsSchema,
  SharedArtifactSchema,
  SharedArtifactSetPublicParamsSchema,
  SharedArtifactStageParamsSchema,
  SharedArtifactStagePosterParamsSchema,
  SharedArtifactStagePosterResultSchema,
  SharedArtifactStageResultSchema,
  SharedArtifactTakedownParamsSchema,
  SharedArtifactUnshareParamsSchema,
  SharedArtifactUnshareResultSchema,
  SharedArtifactUpdateAudienceParamsSchema,
  type CanopyErrorKind,
  type SharedArtifact,
  type SharedArtifactCommitParams,
  type SharedArtifactGetParams,
  type SharedArtifactGetResult,
  type SharedArtifactGrantCreateParams,
  type SharedArtifactGrantRevokeParams,
  type SharedArtifactListParams,
  type SharedArtifactListResult,
  type SharedArtifactRepublishGrant,
  type SharedArtifactRepublishParams,
  type SharedArtifactSetPublicParams,
  type SharedArtifactStageParams,
  type SharedArtifactStagePosterParams,
  type SharedArtifactStagePosterResult,
  type SharedArtifactStageResult,
  type SharedArtifactTakedownParams,
  type SharedArtifactUnshareParams,
  type SharedArtifactUnshareResult,
  type SharedArtifactUpdateAudienceParams,
  type SharedArtifactUpload,
} from '@canopy/protocol/canopy-core';
import {
  MAX_SHARED_ARTIFACT_POSTER_BYTES,
  SHARED_ARTIFACT_MEDIA_TYPE_HEADER,
  SHARED_ARTIFACT_POSTER_MEDIA_TYPES,
  normalizeSharedArtifactSitePagePath,
  sharedArtifactPosterPath,
  sharedArtifactUploadPath,
  type SharedArtifactPosterMediaType,
  type SharedArtifactSiteRefusalReason,
} from '@canopy/protocol/shared-artifacts';
import {
  requestCanopyCloudRaw,
  type CanopyCloudCredentialContext,
} from '../canopy-cloud/client';

/**
 * Electron main's client of the hosted shared artifact service (CAN-8018,
 * docs/shared-artifacts.md). Every operation goes to the web's operations
 * route with the signed-in account's desktop key; bytes go to the staged
 * upload's path. Main is a client here: it holds no artifact authority.
 *
 * Params are validated before a call and results after it with the protocol
 * schemas. Failures reject with {@link SharedArtifactHostedError}, which
 * carries only a protocol kind and code: server text never passes through.
 * Neither the key nor the artifact bytes are ever logged.
 */

/** The web route that serves `core.sharedArtifact.*` to desktop keys. */
export const SHARED_ARTIFACT_OPERATIONS_PATH =
  '/api/v1/shared-artifacts/operations';

const OPERATION_TIMEOUT_MS = 20_000;
/** An 8 MiB upload on a slow uplink. */
const UPLOAD_TIMEOUT_MS = 120_000;
/** A list page of 50 DTOs is well under this. */
const MAX_OPERATION_RESPONSE_BYTES = 1024 * 1024;
const MAX_UPLOAD_RESPONSE_BYTES = 16 * 1024;

export type SharedArtifactHostedErrorCode =
  (typeof SHARED_ARTIFACT_ERROR_CODES)[keyof typeof SHARED_ARTIFACT_ERROR_CODES];

const KNOWN_CODES: ReadonlySet<string> = new Set(
  Object.values(SHARED_ARTIFACT_ERROR_CODES),
);

function isKnownCode(value: unknown): value is SharedArtifactHostedErrorCode {
  return typeof value === 'string' && KNOWN_CODES.has(value);
}

/**
 * A serializable failure: what crosses IPC to the renderer. `detail` and
 * `page` are local site refusal facts (CAN-8079): a constant from
 * `SHARED_ARTIFACT_SITE_REFUSAL_REASONS` beside `unsupportedContent`, and the
 * normalized site-relative path of the page that failed. Never sent to the
 * server, never server text.
 */
export interface SharedArtifactFailure {
  readonly kind: CanopyErrorKind;
  readonly code?: SharedArtifactHostedErrorCode;
  readonly detail?: SharedArtifactSiteRefusalReason;
  readonly page?: string;
}

export class SharedArtifactHostedError extends Error {
  public readonly kind: CanopyErrorKind;
  public readonly code: SharedArtifactHostedErrorCode | undefined;
  public readonly detail: SharedArtifactSiteRefusalReason | undefined;
  public readonly page: string | undefined;

  public constructor(failure: SharedArtifactFailure) {
    super(
      failure.code
        ? `Shared artifact request failed (${failure.kind}, ${failure.code}${failure.detail ? `, ${failure.detail}` : ''}).`
        : `Shared artifact request failed (${failure.kind}).`,
    );
    this.name = 'SharedArtifactHostedError';
    this.kind = failure.kind;
    this.code = failure.code;
    this.detail = failure.detail;
    this.page = failure.page;
  }

  public toFailure(): SharedArtifactFailure {
    if (!this.code) return { kind: this.kind };
    return {
      kind: this.kind,
      code: this.code,
      ...(this.detail === undefined ? {} : { detail: this.detail }),
      ...(this.page === undefined ? {} : { page: this.page }),
    };
  }
}

export function sharedArtifactFailure(
  kind: CanopyErrorKind,
  code?: SharedArtifactHostedErrorCode,
): SharedArtifactHostedError {
  return new SharedArtifactHostedError(code ? { kind, code } : { kind });
}

/**
 * A local site preparation refusal (CAN-8079): `unsupportedContent` with its
 * detail, and the failing page when one did. A `page` that isn't a valid
 * site-relative page path is dropped.
 */
export function sharedArtifactSiteRefusal(
  detail: SharedArtifactSiteRefusalReason,
  page?: string,
): SharedArtifactHostedError {
  const normalizedPage =
    page === undefined ? null : normalizeSharedArtifactSitePagePath(page);
  return new SharedArtifactHostedError({
    kind: 'invalid_argument',
    code: SHARED_ARTIFACT_ERROR_CODES.unsupportedContent,
    detail,
    ...(normalizedPage === null ? {} : { page: normalizedPage }),
  });
}

/** Any thrown value as a serializable failure; unknown values are `unavailable`. */
export function toSharedArtifactFailure(error: unknown): SharedArtifactFailure {
  if (error instanceof SharedArtifactHostedError) return error.toFailure();
  return { kind: 'unavailable' };
}

const ArtifactResultSchema = z.strictObject({
  artifact: SharedArtifactSchema,
});

const RouteFailureSchema = z.object({ error: CanopyErrorPayloadSchema });
const RouteSuccessSchema = z.object({ result: z.unknown() });

function parseJson(text: string | null): unknown {
  if (text === null) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return value;
  } catch {
    return undefined;
  }
}

/** The protocol failure a non-200 operations answer carries, else `unavailable`. */
function operationFailureFrom(
  status: number,
  body: unknown,
): SharedArtifactHostedError {
  const parsed = RouteFailureSchema.safeParse(body);
  if (parsed.success) {
    const { kind, code } = parsed.data.error;
    return sharedArtifactFailure(kind, isKnownCode(code) ? code : undefined);
  }
  // A proxy or gateway page: the status is not authoritative.
  if (status === 401) return sharedArtifactFailure('unauthenticated');
  if (status === 429) return sharedArtifactFailure('resource_exhausted');
  return sharedArtifactFailure('unavailable');
}

/** The upload route answers `{ error, code? }` with these statuses. */
function uploadFailureFrom(
  status: number,
  body: unknown,
): SharedArtifactHostedError {
  const code =
    typeof body === 'object' && body !== null && 'code' in body
      ? body.code
      : undefined;
  switch (status) {
    case 401:
      return sharedArtifactFailure('unauthenticated');
    case 403:
      return code === SHARED_ARTIFACT_ERROR_CODES.publicationDisabled
        ? sharedArtifactFailure(
            'failed_precondition',
            SHARED_ARTIFACT_ERROR_CODES.publicationDisabled,
          )
        : sharedArtifactFailure('permission_denied');
    case 404:
      return sharedArtifactFailure('not_found');
    case 409:
      // The upload is no longer open (expired, or already committed).
      return sharedArtifactFailure(
        'failed_precondition',
        SHARED_ARTIFACT_ERROR_CODES.uploadNotReady,
      );
    case 411:
      return sharedArtifactFailure('invalid_argument');
    case 422:
      // The bytes do not match the stage's length or hash: the source
      // changed under a retried key. The caller mints a new key.
      return sharedArtifactFailure('conflict');
    case 429:
      return sharedArtifactFailure('resource_exhausted');
    default:
      return sharedArtifactFailure('unavailable');
  }
}

const UPLOAD_PATH =
  /^\/api\/v1\/shared-artifacts\/uploads\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The server-supplied upload path, accepted only as exactly the relative
 * path `sharedArtifactUploadPath(upload.id)` builds, so the desktop key goes
 * only to the configured cloud origin.
 */
export function acceptedUploadPath(upload: SharedArtifactUpload): string {
  if (
    !UPLOAD_PATH.test(upload.uploadPath) ||
    upload.uploadPath !== sharedArtifactUploadPath(upload.id)
  )
    throw sharedArtifactFailure('unavailable');
  return upload.uploadPath;
}

/** A poster as read for a gallery tile (CAN-8231). */
export interface SharedArtifactPosterBytes {
  readonly mediaType: SharedArtifactPosterMediaType;
  readonly bytes: Uint8Array;
}

const POSTER_MEDIA_TYPES: ReadonlySet<string> = new Set(
  SHARED_ARTIFACT_POSTER_MEDIA_TYPES,
);

function isPosterMediaType(
  value: string | null,
): value is SharedArtifactPosterMediaType {
  return value !== null && POSTER_MEDIA_TYPES.has(value);
}

const ARTIFACT_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The poster route's statuses as the content route's map (CAN-8231). */
function posterFailureFrom(status: number): SharedArtifactHostedError {
  switch (status) {
    case 401:
      return sharedArtifactFailure('unauthenticated');
    case 404:
      return sharedArtifactFailure('not_found');
    case 429:
      return sharedArtifactFailure('resource_exhausted');
    default:
      return sharedArtifactFailure('unavailable');
  }
}

/**
 * A 429 from the poster route is retried once (CAN-8238), as the web client
 * retries its first one: after what `Retry-After` asks, never less than this
 * floor, with jitter of up to half the wait (at most `RETRY_JITTER_MS`) so
 * tiles refused together don't retry in lockstep. A longer ask than
 * `MAX_RETRY_AFTER_MS`, or none, fails at once.
 */
const POSTER_RETRY_FLOOR_MS = 1_000;
const MAX_RETRY_AFTER_MS = 10_000;
const RETRY_JITTER_MS = 1_000;

/** The wait before retrying a refused poster read, or null for none. */
export function posterRetryDelayMs(
  status: number,
  headers: Headers | undefined,
  random: () => number,
  now: number = Date.now(),
): number | null {
  if (status !== 429) return null;
  const header = headers?.get('retry-after')?.trim();
  if (header === undefined || header === '') return null;
  const askedMs = /^\d+$/.test(header)
    ? Number(header) * 1000
    : Date.parse(header) - now;
  if (!Number.isFinite(askedMs) || askedMs > MAX_RETRY_AFTER_MS) return null;
  const delayMs = Math.max(askedMs, POSTER_RETRY_FLOOR_MS);
  return (
    delayMs + Math.floor(random() * Math.min(delayMs / 2, RETRY_JITTER_MS))
  );
}

/** Resolves after `ms`; the hosted client's retry wait. */
export type SharedArtifactRetryWait = (ms: number) => Promise<void>;

function waitForRetry(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export interface SharedArtifactHostedClient {
  get(params: SharedArtifactGetParams): Promise<SharedArtifactGetResult>;
  list(params: SharedArtifactListParams): Promise<SharedArtifactListResult>;
  stage(params: SharedArtifactStageParams): Promise<SharedArtifactStageResult>;
  /** Stages a poster for a content upload already staged (CAN-8238). */
  stagePoster(
    params: SharedArtifactStagePosterParams,
  ): Promise<SharedArtifactStagePosterResult>;
  commit(params: SharedArtifactCommitParams): Promise<SharedArtifact>;
  updateAudience(
    params: SharedArtifactUpdateAudienceParams,
  ): Promise<SharedArtifact>;
  setPublic(params: SharedArtifactSetPublicParams): Promise<SharedArtifact>;
  unshare(
    params: SharedArtifactUnshareParams,
  ): Promise<SharedArtifactUnshareResult>;
  takedown(params: SharedArtifactTakedownParams): Promise<SharedArtifact>;
  /** Publishes a grant-bound upload as an automation's revision (CAN-8019). */
  republish(params: SharedArtifactRepublishParams): Promise<SharedArtifact>;
  /** D5: returns the caller's own active grant for the automation, if any. */
  grantCreate(
    params: SharedArtifactGrantCreateParams,
  ): Promise<SharedArtifactRepublishGrant>;
  grantRevoke(
    params: SharedArtifactGrantRevokeParams,
  ): Promise<SharedArtifactRepublishGrant>;
  /**
   * `GET`s the latest revision's poster (CAN-8231) from
   * `sharedArtifactPosterPath`, under the content's authorization. Refuses a
   * body over `MAX_SHARED_ARTIFACT_POSTER_BYTES` or of another media type.
   * A 429 is retried once, as `posterRetryDelayMs` allows (CAN-8238).
   */
  readPoster(artifactId: string): Promise<SharedArtifactPosterBytes>;
  /** `PUT`s exactly `bytes` to the staged upload. */
  upload(
    upload: SharedArtifactUpload,
    bytes: Uint8Array,
    mediaType: string,
  ): Promise<void>;
}

export type SharedArtifactRawRequest = typeof requestCanopyCloudRaw;

/**
 * A client bound to one credential context, captured when an action starts,
 * so a flow never continues under another account's key.
 */
export function createSharedArtifactHostedClient(
  credentials: CanopyCloudCredentialContext,
  request: SharedArtifactRawRequest = requestCanopyCloudRaw,
  wait: SharedArtifactRetryWait = waitForRetry,
  random: () => number = Math.random,
): SharedArtifactHostedClient {
  async function call<R>(
    method: string,
    paramsSchema: z.ZodType,
    resultSchema: z.ZodType<R>,
    params: unknown,
  ): Promise<R> {
    const validParams = paramsSchema.safeParse(params);
    if (!validParams.success) throw sharedArtifactFailure('invalid_argument');
    let response: Awaited<ReturnType<SharedArtifactRawRequest>>;
    try {
      response = await request(SHARED_ARTIFACT_OPERATIONS_PATH, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ method, params: validParams.data }),
        timeoutMs: OPERATION_TIMEOUT_MS,
        maxResponseBytes: MAX_OPERATION_RESPONSE_BYTES,
        credentialContext: credentials,
      });
    } catch {
      throw sharedArtifactFailure('unavailable');
    }
    const body = parseJson(response.text);
    if (response.status !== 200)
      throw operationFailureFrom(response.status, body);
    const success = RouteSuccessSchema.safeParse(body);
    if (!success.success) throw sharedArtifactFailure('unavailable');
    const result = resultSchema.safeParse(success.data.result);
    if (!result.success) throw sharedArtifactFailure('unavailable');
    return result.data;
  }

  return {
    get: (params) =>
      call(
        'core.sharedArtifact.get',
        SharedArtifactGetParamsSchema,
        SharedArtifactGetResultSchema,
        params,
      ),
    list: (params) =>
      call(
        'core.sharedArtifact.list',
        SharedArtifactListParamsSchema,
        SharedArtifactListResultSchema,
        params,
      ),
    stage: (params) =>
      call(
        'core.sharedArtifact.stage',
        SharedArtifactStageParamsSchema,
        SharedArtifactStageResultSchema,
        params,
      ),
    stagePoster: (params) =>
      call(
        'core.sharedArtifact.stagePoster',
        SharedArtifactStagePosterParamsSchema,
        SharedArtifactStagePosterResultSchema,
        params,
      ),
    commit: async (params) =>
      (
        await call(
          'core.sharedArtifact.commit',
          SharedArtifactCommitParamsSchema,
          ArtifactResultSchema,
          params,
        )
      ).artifact,
    updateAudience: async (params) =>
      (
        await call(
          'core.sharedArtifact.updateAudience',
          SharedArtifactUpdateAudienceParamsSchema,
          ArtifactResultSchema,
          params,
        )
      ).artifact,
    setPublic: async (params) =>
      (
        await call(
          'core.sharedArtifact.setPublic',
          SharedArtifactSetPublicParamsSchema,
          ArtifactResultSchema,
          params,
        )
      ).artifact,
    unshare: (params) =>
      call(
        'core.sharedArtifact.unshare',
        SharedArtifactUnshareParamsSchema,
        SharedArtifactUnshareResultSchema,
        params,
      ),
    takedown: async (params) =>
      (
        await call(
          'core.sharedArtifact.takedown',
          SharedArtifactTakedownParamsSchema,
          ArtifactResultSchema,
          params,
        )
      ).artifact,
    republish: async (params) =>
      (
        await call(
          'core.sharedArtifact.republish',
          SharedArtifactRepublishParamsSchema,
          ArtifactResultSchema,
          params,
        )
      ).artifact,
    grantCreate: async (params) =>
      (
        await call(
          'core.sharedArtifact.grant.create',
          SharedArtifactGrantCreateParamsSchema,
          SharedArtifactGrantResultSchema,
          params,
        )
      ).grant,
    grantRevoke: async (params) =>
      (
        await call(
          'core.sharedArtifact.grant.revoke',
          SharedArtifactGrantRevokeParamsSchema,
          SharedArtifactGrantResultSchema,
          params,
        )
      ).grant,
    readPoster: async (artifactId) => {
      const id = artifactId.toLowerCase();
      if (!ARTIFACT_ID.test(id))
        throw sharedArtifactFailure('invalid_argument');
      let response: Awaited<ReturnType<SharedArtifactRawRequest>>;
      for (let attempt = 0; ; attempt += 1) {
        try {
          response = await request(sharedArtifactPosterPath(id), {
            method: 'GET',
            headers: { Accept: 'application/octet-stream' },
            timeoutMs: OPERATION_TIMEOUT_MS,
            maxResponseBytes: MAX_SHARED_ARTIFACT_POSTER_BYTES,
            credentialContext: credentials,
            responseAs: 'bytes',
          });
        } catch {
          throw sharedArtifactFailure('unavailable');
        }
        const delayMs =
          attempt === 0
            ? posterRetryDelayMs(response.status, response.headers, random)
            : null;
        if (delayMs === null) break;
        await wait(delayMs);
      }
      if (response.status !== 200) throw posterFailureFrom(response.status);
      const mediaType =
        response.headers?.get(SHARED_ARTIFACT_MEDIA_TYPE_HEADER) ?? null;
      if (
        response.bytes === undefined ||
        response.bytes.byteLength < 1 ||
        !isPosterMediaType(mediaType)
      )
        throw sharedArtifactFailure('unavailable');
      return { mediaType, bytes: response.bytes };
    },
    upload: async (upload, bytes, mediaType) => {
      const path = acceptedUploadPath(upload);
      if (bytes.byteLength !== upload.maxBytes)
        throw sharedArtifactFailure('conflict');
      // A copy on its own ArrayBuffer, as fetch takes it.
      const body = new Uint8Array(bytes.byteLength);
      body.set(bytes);
      let response: Awaited<ReturnType<SharedArtifactRawRequest>>;
      try {
        response = await request(path, {
          method: 'PUT',
          headers: {
            Accept: 'application/json',
            // A byte-array body is sent with its exact Content-Length.
            'Content-Type': 'application/octet-stream',
            [SHARED_ARTIFACT_MEDIA_TYPE_HEADER]: mediaType,
          },
          body,
          timeoutMs: UPLOAD_TIMEOUT_MS,
          maxResponseBytes: MAX_UPLOAD_RESPONSE_BYTES,
          credentialContext: credentials,
        });
      } catch {
        throw sharedArtifactFailure('unavailable');
      }
      if (response.status === 204 || response.status === 200) return;
      throw uploadFailureFrom(response.status, parseJson(response.text));
    },
  };
}
