import { setTimeout as delay } from 'node:timers/promises';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  createCloudAccountAuthorizationPort,
  CloudAccountAuthorizationError,
  type DaemonCloudAccountServices,
  type DaemonCloudEndpoint,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import {
  CORE_PIPELINE_SHARED_INSTRUCTION_DEFINITIONS,
  CORE_PIPELINE_SHARED_QUERY_DEFINITIONS,
  PipelineSharedDetailSchema,
  PipelineSharedListResultSchema,
  PipelineSharedPublishToPublicResultSchema,
  type CanopyErrorKind,
} from '@canopy/protocol/canopy-core';
import {
  PIPELINE_PACKAGE_CLIENT_VERSION,
  PIPELINE_PACKAGE_VERSION_HEADER,
} from '@canopy/protocol/pipelines';

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  body?: object;
  version?: number;
  /** The caller's validator; a 304 answers `not-modified`. */
  ifNoneMatch?: string;
  /** A write's precondition; the cloud answers 412 when it fails. */
  ifMatch?: string;
}
export type SendResult =
  | { status: 'fresh'; body: unknown; etag: string | null }
  | { status: 'not-modified' };

/** A hosted share family: its cloud resource, codes and service name. */
export interface DaemonCloudShareFamily {
  resource: 'pipelines' | 'automations';
  code: 'core.pipeline.shared' | 'core.automation.shared';
  service: 'workflow' | 'automation';
}
const PIPELINES: DaemonCloudShareFamily = {
  resource: 'pipelines',
  code: 'core.pipeline.shared',
  service: 'workflow',
};

function mismatch(
  family: DaemonCloudShareFamily,
  authorizationRefusal?: 'signed-out' | 'session-expired' | 'stale-lease',
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: `${family.code}.accountMismatch`,
    message: 'The signed-in account changed.',
    retry: { kind: 'never' },
    ...(authorizationRefusal && { details: { authorizationRefusal } }),
  });
}

function unavailable(
  family: DaemonCloudShareFamily,
  networkFailure = false,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: `${family.code}.cloudUnavailable`,
    message: `The ${family.service} service is unavailable.`,
    ...(networkFailure && { details: { networkFailure: true } }),
    retry: { kind: 'never' },
  });
}

async function readJson(response: Response): Promise<unknown> {
  if (!response.body) return null;
  // A 10 MiB workflow grows several times once JSON escapes it, and a list
  // page carries up to its page of rows with package summaries.
  const limit = response.ok ? 256 * 1024 * 1024 : 16 * 1024;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let length = 0;
  let text = '';
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      length += result.value.byteLength;
      if (length > limit) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(result.value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(text + decoder.decode());
  } catch {
    return null;
  }
}

function errorKind(status: number, validated: boolean): CanopyErrorKind {
  if (!validated || status >= 500 || status === 408 || status === 429)
    return 'unavailable';
  if (status === 401) return 'unauthenticated';
  if (status === 403) return 'permission_denied';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  return 'invalid_argument';
}

// A Cloud credential (csk_...) never crosses into a reply, even unlabeled.
const CREDENTIAL = /csk_[\w-]{8,}/i;

function token(value: unknown): string | undefined {
  return typeof value === 'string' &&
    /^[\w.:-]{1,128}$/.test(value) &&
    !CREDENTIAL.test(value)
    ? value
    : undefined;
}

function failure(
  family: DaemonCloudShareFamily,
  response: Response,
  body: unknown,
): CanopyOperationError {
  const json =
    response.headers
      .get('content-type')
      ?.toLowerCase()
      .split(';')[0]
      ?.trim() === 'application/json' &&
    typeof body === 'object' &&
    body !== null
      ? body
      : {};
  const error = 'error' in json ? json.error : undefined;
  const nested = typeof error === 'object' && error !== null ? error : {};
  const message = 'message' in nested ? nested.message : error;
  const validatedServerError =
    typeof message === 'string' && message.trim().length > 0;
  const serverCode = token(
    'code' in nested ? nested.code : 'code' in json ? json.code : undefined,
  );
  const required =
    'requiredPackageVersion' in json ? json.requiredPackageVersion : undefined;
  const serverReason = token(
    'reason' in json
      ? json.reason
      : 'reason' in nested
        ? nested.reason
        : undefined,
  );
  const serverOrganizationId = token(
    'organizationId' in json
      ? json.organizationId
      : 'organizationId' in nested
        ? nested.organizationId
        : undefined,
  );
  const retry = response.headers.get('retry-after');
  const retryMs =
    retry && /^\d+$/.test(retry)
      ? Number(retry) * 1000
      : Date.parse(retry ?? '') - Date.now();
  const status = response.status;
  const kind = errorKind(status, validatedServerError);
  const requestId = token(
    response.headers.get('x-request-id') ?? response.headers.get('request-id'),
  );
  return new CanopyOperationError({
    kind,
    code:
      kind === 'not_found'
        ? `${family.code}.notFound`
        : kind === 'unavailable'
          ? `${family.code}.cloudUnavailable`
          : kind === 'invalid_argument' || kind === 'conflict'
            ? `${family.code}.invalidRequest`
            : `${family.code}.capabilityUnavailable`,
    message:
      validatedServerError &&
      status >= 400 &&
      status < 500 &&
      status !== 401 &&
      !/bearer\s|authorization:|api[_-]?key\s*[=:]/i.test(message) &&
      !CREDENTIAL.test(message)
        ? message.trim().slice(0, 1024)
        : `The ${family.service} service declined the request.`,
    retry: { kind: 'never' },
    details: {
      httpStatus: status,
      validatedServerError,
      ...(serverCode && { serverCode }),
      ...(requestId && { requestId }),
      ...(serverReason && { serverReason }),
      ...(serverOrganizationId && { serverOrganizationId }),
      ...(Number.isSafeInteger(retryMs) &&
        retryMs >= 0 && { retryAfterMs: retryMs }),
      ...(typeof required === 'number' &&
        Number.isSafeInteger(required) && { requiredPackageVersion: required }),
    },
  });
}

interface ResultSchema<T> {
  safeParse(body: unknown): { success: true; data: T } | { success: false };
}

/** A share family's signed cloud requests (createDaemonCloudShareTransport). */
export interface DaemonCloudShareTransport {
  send: (
    ctx: CanopyHandlerContext,
    generation: number,
    path: string,
    opts?: RequestOptions,
  ) => Promise<SendResult>;
  /** A 2xx body; a conditional read never comes here. */
  fresh: (
    ctx: CanopyHandlerContext,
    generation: number,
    path: string,
    opts?: RequestOptions,
  ) => Promise<unknown>;
  parse: <T>(schema: ResultSchema<T>, body: unknown) => T;
}

function parseWith<T>(
  family: DaemonCloudShareFamily,
  schema: ResultSchema<T>,
  body: unknown,
): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success)
    throw new CanopyOperationError({
      kind: 'internal',
      code: `${family.code}.failed`,
      message: `The ${family.service} service returned an invalid response.`,
      retry: { kind: 'never' },
      details: { invalidCloudResult: true },
    });
  return parsed.data;
}

/**
 * One signed request at a time to a hosted share family, under the daemon's
 * cloud account: the generation lease, account fence and failure mapping the
 * shared workflow ops proved (CAN-9910).
 */
export function createDaemonCloudShareTransport(
  { authority }: DaemonCloudAccountServices,
  cloud: DaemonCloudEndpoint,
  family: DaemonCloudShareFamily,
): DaemonCloudShareTransport {
  const auth = createCloudAccountAuthorizationPort(authority);
  const base =
    cloud.baseUrl + '/api/v1/' + cloud.apiNamespace + '/' + family.resource;
  // The daemon keeps no pages. Electron main keeps each lane's page and ETag
  // keyed by account and context, and sends the ETag back as `ifNoneMatch`;
  // a 304 is only trusted after the server authorized this generation.

  async function send(
    ctx: CanopyHandlerContext,
    generation: number,
    path: string,
    opts: RequestOptions = {},
  ): Promise<SendResult> {
    // Match the desktop Cloud GET retry budget. Every attempt re-leases
    // the same generation. Mutations never enter this loop.
    for (const wait of opts.method && opts.method !== 'GET'
      ? []
      : [400, 1500]) {
      try {
        return await attempt(ctx, generation, path, opts);
      } catch (error) {
        const details =
          error instanceof CanopyOperationError
            ? error.payload.details
            : undefined;
        if (
          !details ||
          typeof details !== 'object' ||
          Array.isArray(details) ||
          ctx.signal.aborted ||
          (details.networkFailure !== true &&
            ![502, 503, 504].some((status) => status === details.httpStatus))
        )
          throw error;
        const ms =
          typeof details.retryAfterMs === 'number'
            ? Math.min(5000, details.retryAfterMs)
            : wait;
        // A caller that leaves mid-wait gets the attempt's own failure.
        await delay(ms, undefined, { signal: ctx.signal }).catch(() => {
          throw error;
        });
      }
    }
    return attempt(ctx, generation, path, opts);
  }

  async function attempt(
    ctx: CanopyHandlerContext,
    generation: number,
    path: string,
    opts: RequestOptions = {},
  ): Promise<SendResult> {
    const expected = ctx.metadata.expectedCloudAccountId;
    if (!expected) throw mismatch(family);
    const method = opts.method ?? 'GET';
    const probe = authority.beginProbe();
    const lease = await auth.lease(generation).catch((error: unknown) => {
      if (
        error instanceof CloudAccountAuthorizationError &&
        (error.reason === 'signed-out' ||
          error.reason === 'session-expired' ||
          error.reason === 'stale-lease')
      )
        throw mismatch(family, error.reason);
      throw new CanopyOperationError({
        kind: 'unavailable',
        code: `${family.code}.hostUnattached`,
        message: 'Cloud account unavailable.',
        retry: { kind: 'never' },
      });
    });
    const headers = new Headers({ Accept: 'application/json' });
    if (opts.version)
      headers.set(PIPELINE_PACKAGE_VERSION_HEADER, String(opts.version));
    if (opts.ifNoneMatch) headers.set('If-None-Match', opts.ifNoneMatch);
    if (opts.ifMatch) headers.set('If-Match', opts.ifMatch);
    if (opts.body) headers.set('Content-Type', 'application/json');
    const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(15000)]);
    try {
      if (lease.accountId !== expected) throw mismatch(family);
      try {
        lease.apply(headers);
      } catch (error) {
        // Only a superseded lease means the account moved; a credential the
        // daemon cannot apply is an outage, never a revoked account.
        if (
          error instanceof CloudAccountAuthorizationError &&
          error.reason === 'stale-lease'
        )
          throw mismatch(family, 'stale-lease');
        throw new CanopyOperationError({
          kind: 'unavailable',
          code: `${family.code}.hostUnattached`,
          message: 'Cloud account unavailable.',
          retry: { kind: 'never' },
        });
      }
      let response: Response;
      let body: unknown;
      try {
        response = await fetch(base + path, {
          method,
          headers,
          signal,
          redirect: 'error',
          ...(opts.body && { body: JSON.stringify(opts.body) }),
        });
        body = await readJson(response);
      } catch {
        throw unavailable(family, true);
      }
      const current = await auth.current();
      if (
        current.kind !== 'ok' ||
        current.credentialGeneration !== generation ||
        current.accountId !== expected ||
        current.sessionExpired
      )
        throw unavailable(family);
      if (response.status === 304 && opts.ifNoneMatch)
        return { status: 'not-modified' };
      if (!response.ok) {
        const refusal = failure(family, response, body);
        if (refusal.payload.kind === 'unauthenticated') {
          await authority
            .recordCredentialRejected(generation, 'rejected', probe)
            .catch(() => undefined);
        }
        throw refusal;
      }
      return { status: 'fresh', body, etag: response.headers.get('etag') };
    } catch (error) {
      if (error instanceof CanopyOperationError) throw error;
      throw unavailable(family);
    } finally {
      lease.release();
    }
  }

  async function fresh(
    ctx: CanopyHandlerContext,
    generation: number,
    path: string,
    opts: RequestOptions = {},
  ): Promise<unknown> {
    const result = await send(ctx, generation, path, opts);
    // Only a conditional read can answer 304, and it never comes here.
    if (result.status !== 'fresh') throw unavailable(family);
    return result.body;
  }

  return {
    send,
    fresh,
    parse: (schema, body) => parseWith(family, schema, body),
  };
}

export function createDaemonPipelineSharedModule(
  services: DaemonCloudAccountServices,
  cloud: DaemonCloudEndpoint,
): RuntimeModule {
  const { send, fresh, parse } = createDaemonCloudShareTransport(
    services,
    cloud,
    PIPELINES,
  );
  return defineRuntimeModule({
    name: 'core.pipeline.shared',
    plane: 'core',
    definitions: {
      queries: CORE_PIPELINE_SHARED_QUERY_DEFINITIONS,
      instructions: CORE_PIPELINE_SHARED_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.pipeline.shared.list': async (
          { credentialGeneration, ifNoneMatch, ...filters },
          ctx,
        ) => {
          delete filters._meta;
          const query = new URLSearchParams();
          for (const [key, value] of Object.entries(filters))
            if (
              typeof value === 'number' ||
              (typeof value === 'string' && value !== '')
            )
              query.set(key, String(value));
          const path = query.size ? '?' + query.toString() : '';
          const result = await send(ctx, credentialGeneration, path, {
            ...(ifNoneMatch !== undefined && { ifNoneMatch }),
          });
          if (result.status === 'not-modified')
            return { status: 'not-modified' as const };
          const page = parse(PipelineSharedListResultSchema, result.body);
          const etag =
            result.etag && /^[!-~]{1,512}$/.test(result.etag)
              ? result.etag
              : null;
          return { status: 'fresh' as const, ...page, etag };
        },
        'core.pipeline.shared.get': async (
          { remoteId, credentialGeneration },
          ctx,
        ) => {
          const read = (version: number): Promise<unknown> =>
            fresh(ctx, credentialGeneration, '/' + remoteId, { version });
          let body: unknown;
          try {
            body = await read(PIPELINE_PACKAGE_CLIENT_VERSION);
          } catch (error) {
            const details =
              error instanceof CanopyOperationError
                ? error.payload.details
                : undefined;
            if (
              !details ||
              typeof details !== 'object' ||
              Array.isArray(details) ||
              details.httpStatus !== 426 ||
              details.serverCode !== 'pipeline_package_client_upgrade_required'
            )
              throw error;
            const required = details.requiredPackageVersion;
            if (
              typeof required !== 'number' ||
              required < 1 ||
              required >= PIPELINE_PACKAGE_CLIENT_VERSION
            )
              throw error;
            body = await read(required);
          }
          return parse(PipelineSharedDetailSchema, body);
        },
      },
      instructions: {
        'core.pipeline.shared.create': async (
          { credentialGeneration, ...fields },
          ctx,
        ) => {
          delete fields._meta;
          return parse(
            PipelineSharedDetailSchema,
            await fresh(ctx, credentialGeneration, '', {
              method: 'POST',
              body: fields,
            }),
          );
        },
        'core.pipeline.shared.update': async (
          { remoteId, credentialGeneration, ...fields },
          ctx,
        ) => {
          delete fields._meta;
          return parse(
            PipelineSharedDetailSchema,
            await fresh(ctx, credentialGeneration, '/' + remoteId, {
              method: 'PUT',
              body: fields,
            }),
          );
        },
        'core.pipeline.shared.delete': async (
          { remoteId, credentialGeneration },
          ctx,
        ) => {
          await send(ctx, credentialGeneration, '/' + remoteId, {
            method: 'DELETE',
          });
          return null;
        },
        'core.pipeline.shared.publishToPublic': async (
          { remoteId, credentialGeneration },
          ctx,
        ) =>
          parse(
            PipelineSharedPublishToPublicResultSchema,
            await fresh(
              ctx,
              credentialGeneration,
              '/' + remoteId + '/public-share',
              { method: 'POST' },
            ),
          ),
        'core.pipeline.shared.revokePublic': async (
          { remoteId, credentialGeneration },
          ctx,
        ) => {
          await send(
            ctx,
            credentialGeneration,
            '/' + remoteId + '/public-share',
            { method: 'DELETE' },
          );
          return null;
        },
      },
      streams: {},
    },
  });
}
