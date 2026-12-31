import { createHash, randomUUID } from 'node:crypto';
import { saveCreatedPipelineLink } from '@canopy/core-runtime/node/pipeline/daemon';
import { setTimeout as delay } from 'node:timers/promises';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyDispatcher,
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
  PipelineCuratedListResultSchema,
  PipelineCuratedSummarySchema,
  PipelineSharedDetailSchema,
  PipelineSharedGetParamsSchema,
  type PipelineSharedDetail,
  type PipelineSharedInstallPinResolveResult,
  type PipelineSharedInstallPinVerifyResult,
  isUnknownKeyedWriteOutcome,
  PIPELINE_GRANTS,
  PIPELINE_PROJECT_GRANTS,
  PIPELINE_SHARED_LINK_REVISION,
  PipelineSharedListResultSchema,
  PipelineSharedPublishToPublicResultSchema,
  type CanopyErrorKind,
} from '@canopy/protocol/canopy-core';
import {
  canonicalizePipelinePackageManifest,
  PIPELINE_PACKAGE_CLIENT_VERSION,
  PIPELINE_PACKAGE_VERSION_HEADER,
  validatePipelinePackageManifest,
  type PipelinePackageManifestV1,
} from '@canopy/protocol/pipelines';
import { readCuratedPipelineListResponse } from '@canopy/protocol/pipeline-catalog';

const CURATED_SUMMARY_FIELDS = PipelineCuratedSummarySchema.keyof().options;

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
  /** An unbranded catalog under `/api/v1/`, read in place of the resource. */
  catalog?: 'curated-automations' | 'curated-bot-templates';
  /**
   * CAN-9910: the resource's package API, unbranded under `/api/v1/`
   * (`/api/v1/pipelines/{id}/package`), with the resource's own semantics.
   */
  packageApi?: true;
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

/** A failure main would answer from a cached page: no answer, or a 5xx. */
function outage(error: unknown): boolean {
  if (!(error instanceof CanopyOperationError)) return false;
  const { kind, details } = error.payload;
  // A hosted status decides first, as main's classifier reads it (a 429 is
  // `unavailable` here but never an outage there).
  if (
    details !== null &&
    typeof details === 'object' &&
    !Array.isArray(details) &&
    typeof details.httpStatus === 'number'
  )
    return details.httpStatus >= 500;
  return kind === 'unavailable';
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
  /** Keep only the kind and status: the account could not be fenced. */
  statusOnly = false,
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
      !statusOnly &&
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
      ...(!statusOnly && {
        ...(serverCode && { serverCode }),
        ...(requestId && { requestId }),
        ...(serverReason && { serverReason }),
        ...(serverOrganizationId && { serverOrganizationId }),
        ...(Number.isSafeInteger(retryMs) &&
          retryMs >= 0 && { retryAfterMs: retryMs }),
        ...(typeof required === 'number' &&
          Number.isSafeInteger(required) && {
            requiredPackageVersion: required,
          }),
      }),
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
    cloud.baseUrl +
    '/api/v1/' +
    (family.catalog ??
      (family.packageApi ? '' : cloud.apiNamespace + '/') + family.resource);
  // The daemon keeps no pages. Electron main keeps each lane's page and ETag
  // keyed by account and context, and sends the ETag back as `ifNoneMatch`;
  // a 304 is only trusted after the server authorized this generation.

  async function send(
    ctx: CanopyHandlerContext,
    generation: number,
    path: string,
    opts: RequestOptions = {},
  ): Promise<SendResult> {
    if (!family.catalog) return retrying(ctx, generation, path, opts);
    // CAN-9910: main answers a catalog outage from its cached page, so a
    // catalog result, and every failure main would treat as an outage,
    // first passes one snapshot of the credential it was read under.
    let result: SendResult;
    try {
      result = await retrying(ctx, generation, path, opts);
    } catch (error) {
      if (outage(error)) await fence(ctx, generation, 'failure');
      throw error;
    }
    await fence(ctx, generation, 'result');
    return result;
  }

  /**
   * One authority snapshot (its pending refusal included, as bot sharing
   * reads it): a refused, expired, moved or rotated credential is the typed
   * refusal. Unreadable custody fails a result as an outage and
   * leaves a failure as it was.
   */
  async function fence(
    ctx: CanopyHandlerContext,
    generation: number,
    stage: 'before' | 'result' | 'failure',
  ): Promise<void> {
    // The authorization port's epoch-checked snapshot first.
    const current = await auth.current().catch((error: unknown) => {
      if (
        error instanceof CloudAccountAuthorizationError &&
        (error.reason === 'signed-out' ||
          error.reason === 'session-expired' ||
          error.reason === 'stale-lease')
      )
        throw mismatch(family, error.reason);
      if (stage !== 'failure') throw unavailable(family);
      return null;
    });
    if (current === null) return;
    if (current.kind !== 'ok') {
      if (stage !== 'failure') throw unavailable(family);
      return;
    }
    if (current.sessionExpired) throw mismatch(family, 'session-expired');
    if (
      current.credentialGeneration !== generation ||
      current.accountId !== ctx.metadata.expectedCloudAccountId
    )
      throw mismatch(family);
    // Then the refusal the authority holds but has not made durable yet,
    // which must describe the same credential: a snapshot that moved in
    // between is refused too.
    const held = await authority.read();
    if (
      held.kind !== 'ok' ||
      held.credentialRefused === true ||
      held.credentialGeneration !== current.credentialGeneration ||
      held.record?.accountId !== current.accountId
    )
      throw mismatch(family);
  }

  async function retrying(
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
      // CAN-9910: a catalog read sends nothing while the authority holds a
      // refusal of this credential, one not yet durable included (as bot
      // sharing reads it), or has moved off it.
      if (family.catalog) await fence(ctx, generation, 'before');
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
      } catch {
        throw unavailable(family, true);
      }
      try {
        body = await readJson(response);
      } catch {
        // CAN-9910: a refusal whose body failed to read keeps its status,
        // with the generic message; only a success body is a network failure.
        if (response.ok) throw unavailable(family, true);
        body = undefined;
      }
      // CAN-9910: a received refusal re-reads once past a concurrent 401's
      // stale-lease. One 401 notifies twice, so a second superseded read
      // keeps the refusal's kind and status only: no server text or details
      // are tied to an account the checks below could not fence.
      const superseded = (error: unknown): null => {
        // CAN-9910: a catalog success whose credential was refused while
        // this check ran is that refusal, never an outage main's cached
        // page would answer.
        if (
          response.ok &&
          family.catalog &&
          error instanceof CloudAccountAuthorizationError &&
          (error.reason === 'signed-out' ||
            error.reason === 'session-expired' ||
            error.reason === 'stale-lease')
        )
          throw mismatch(family, error.reason);
        if (
          response.ok ||
          !(error instanceof CloudAccountAuthorizationError) ||
          error.reason !== 'stale-lease'
        )
          throw error;
        return null;
      };
      const current =
        (await auth.current().catch(superseded)) ??
        (await auth.current().catch(superseded));
      if (current === null) {
        // A 401 is still recorded below; the authority fences its generation.
        if (response.status === 304) throw unavailable(family);
      } else {
        // Unreadable custody is an outage. A catalog read's received 4xx
        // keeps its kind and status only, since the account could not be
        // fenced, and a 401 is still recorded for its generation.
        if (current.kind !== 'ok') {
          if (
            family.catalog &&
            !response.ok &&
            response.status < 500 &&
            response.status !== 304
          ) {
            if (response.status === 401)
              await authority
                .recordCredentialRejected(generation, 'rejected', probe)
                .catch(() => undefined);
            throw failure(family, response, body, true);
          }
          throw unavailable(family);
        }
        if (
          current.credentialGeneration !== generation ||
          current.accountId !== expected
        )
          // A catalog read's credential moved under it: refused, not an
          // outage (CAN-9910).
          throw family.catalog ? mismatch(family) : unavailable(family);
        // CAN-9910: a refusal received for this same account and credential
        // stays a refusal even if another request just marked the session
        // expired; only a success needs the session still live.
        if (current.sessionExpired) {
          // A catalog read's known expiry wins over a server failure, which
          // main would answer from its cached page.
          if (
            !response.ok &&
            response.status !== 304 &&
            !(family.catalog && response.status >= 500)
          )
            throw failure(family, response, body);
          // A catalog read is never answered from main's cached page once
          // its session expired: main sees the expiry, not an outage.
          if (family.catalog) throw mismatch(family, 'session-expired');
          throw unavailable(family);
        }
      }
      if (response.status === 304 && opts.ifNoneMatch)
        return { status: 'not-modified' };
      if (!response.ok) {
        const refusal = failure(family, response, body, current === null);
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

/** One package read under the current client version, stepping down once on 426. */
export async function readPackageVersioned(
  read: (version: number) => Promise<unknown>,
): Promise<unknown> {
  try {
    return await read(PIPELINE_PACKAGE_CLIENT_VERSION);
  } catch (error) {
    const details =
      error instanceof CanopyOperationError ? error.payload.details : undefined;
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
    return await read(required);
  }
}

/** Unauthenticated GET transport to a hosted public-shares resource (no credentials). */
export interface DaemonPublicCloudTransport {
  fresh: (
    ctx: CanopyHandlerContext,
    path: string,
    opts?: Pick<RequestOptions, 'version'>,
  ) => Promise<unknown>;
}

/**
 * Unauthenticated GET requests to `/api/v1/public-shares/<resource>` on the
 * build's Cloud origin. Never reads or attaches any Cloud account credential
 * and never follows cross-origin redirects.
 */
export function createDaemonPublicCloudTransport(
  cloud: DaemonCloudEndpoint,
  family: DaemonCloudShareFamily,
): DaemonPublicCloudTransport {
  const base = `${cloud.baseUrl}/api/v1/public-shares/${family.resource}`;

  async function attempt(
    ctx: CanopyHandlerContext,
    path: string,
    opts: Pick<RequestOptions, 'version'> = {},
  ): Promise<unknown> {
    const headers = new Headers({ Accept: 'application/json' });
    if (opts.version)
      headers.set(PIPELINE_PACKAGE_VERSION_HEADER, String(opts.version));
    const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(15000)]);
    let response: Response;
    let body: unknown;
    try {
      response = await fetch(base + path, {
        method: 'GET',
        headers,
        signal,
        redirect: 'error',
      });
    } catch {
      throw unavailable(family, true);
    }
    try {
      body = await readJson(response);
    } catch {
      if (response.ok) throw unavailable(family, true);
      body = undefined;
    }
    if (!response.ok) throw failure(family, response, body);
    return body;
  }

  async function fresh(
    ctx: CanopyHandlerContext,
    path: string,
    opts: Pick<RequestOptions, 'version'> = {},
  ): Promise<unknown> {
    for (const wait of [400, 1500]) {
      try {
        return await attempt(ctx, path, opts);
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
        await delay(ms, undefined, { signal: ctx.signal }).catch(() => {
          throw error;
        });
      }
    }
    return attempt(ctx, path, opts);
  }

  return { fresh };
}

// Only the inner definition operation is keyed. Honor its replay directive
// with one key and one time budget, even if the outer caller disconnects.
export async function settleDefinitionLink(
  write: (
    metadata: { idempotencyKey: string },
    signal: AbortSignal,
  ) => Promise<unknown>,
): Promise<void> {
  const metadata = { idempotencyKey: randomUUID() };
  const signal = AbortSignal.timeout(30_000);
  let uncertain: CanopyOperationError | undefined;
  for (let backoff = 1000; ; backoff = Math.min(8000, backoff * 2)) {
    try {
      await write(metadata, signal);
      return;
    } catch (error) {
      if (!(error instanceof CanopyOperationError)) throw error;
      if (isUnknownKeyedWriteOutcome(error.payload)) uncertain ??= error;
      const retry = error.payload.retry;
      if (retry.kind !== 'same_idempotency_key') throw uncertain ?? error;
      // A later refusal cannot disprove an earlier possible commit.
      await delay(Math.max(backoff, retry.delayMs ?? 0), undefined, {
        signal,
      }).catch(() => {
        throw uncertain ?? error;
      });
    }
  }
}

function requireLinkGrant(
  ctx: CanopyHandlerContext,
  grant: typeof PIPELINE_GRANTS.write | typeof PIPELINE_PROJECT_GRANTS.write,
): void {
  if (!ctx.caller.grants.includes(grant))
    throw new CanopyOperationError({
      kind: 'permission_denied',
      code: 'core.pipeline.shared.capabilityUnavailable',
      message: 'Workflow share links are unavailable.',
      retry: { kind: 'never' },
    });
}

export function createDaemonPipelineSharedModule(
  services: DaemonCloudAccountServices,
  cloud: DaemonCloudEndpoint,
  dispatcher: () => CanopyDispatcher,
): RuntimeModule {
  const { send, fresh, parse } = createDaemonCloudShareTransport(
    services,
    cloud,
    PIPELINES,
  );
  const packages = createDaemonCloudShareTransport(services, cloud, {
    ...PIPELINES,
    packageApi: true,
  });
  function readDetail(
    ctx: CanopyHandlerContext,
    credentialGeneration: number,
    remoteId: string,
  ): Promise<unknown> {
    return readVersioned((version) =>
      fresh(ctx, credentialGeneration, '/' + remoteId, { version }),
    );
  }
  /** One read under the package client version, or the older one it names. */
  const readVersioned = readPackageVersioned;
  /*
   * CAN-9910: a schedule's pin of a shared workflow. The detail decides the
   * pin; a package pin is checked against the manifest the cloud serves for
   * it (its digest recomputed, its workflow hash compared). The blobs are not
   * read here: the run that uses the package downloads and checks them.
   */
  async function readPinTarget(
    ctx: CanopyHandlerContext,
    credentialGeneration: number,
    remoteId: string,
  ): Promise<{
    detail: PipelineSharedDetail;
    target: { name: string; owner?: PipelineSharedDetail['owner'] };
    pipelineContentHash: string;
    distributionMode: 'package' | 'definition_only';
  }> {
    const detail = parse(
      PipelineSharedDetailSchema,
      await readDetail(ctx, credentialGeneration, remoteId),
    );
    // A pin names this workflow only: another workflow's detail is invalid.
    // Cloud answers a UUID in its canonical lowercase form.
    if (detail.id.toLowerCase() !== remoteId.toLowerCase())
      throw new CanopyOperationError({
        kind: 'internal',
        code: 'core.pipeline.shared.failed',
        message: 'The workflow service returned an invalid response.',
        retry: { kind: 'never' },
        details: { invalidCloudResult: true },
      });
    return {
      detail,
      target: {
        name: detail.name,
        ...(detail.owner !== undefined && { owner: detail.owner }),
      },
      pipelineContentHash: createHash('sha256')
        .update(detail.rawPipeline)
        .digest('hex'),
      distributionMode: detail.distributionMode ?? 'definition_only',
    };
  }
  async function packageServesPin(
    ctx: CanopyHandlerContext,
    credentialGeneration: number,
    remoteId: string,
    packageDigest: string,
    pipelineContentHash: string,
  ): Promise<boolean> {
    const query = new URLSearchParams({ expectedPackageDigest: packageDigest });
    const body = await readVersioned((version) =>
      packages.fresh(
        ctx,
        credentialGeneration,
        '/' + remoteId + '/package?' + query.toString(),
        { version },
      ),
    );
    if (typeof body !== 'object' || body === null) return false;
    const { digest, manifest } = body as Record<string, unknown>;
    if (digest !== packageDigest) return false;
    if (!validatePipelinePackageManifest(manifest).ok) return false;
    const valid = manifest as PipelinePackageManifestV1;
    const computed =
      'pp:v1:' +
      createHash('sha256')
        .update(canonicalizePipelinePackageManifest(valid))
        .digest('base64url');
    return (
      computed === packageDigest &&
      valid.pipelineContentHash === pipelineContentHash
    );
  }
  return defineRuntimeModule({
    name: 'core.pipeline.shared',
    schemaRevisions: {
      'core.pipeline.shared.create': PIPELINE_SHARED_LINK_REVISION,
      'core.pipeline.shared.delete': PIPELINE_SHARED_LINK_REVISION,
    },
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
        // CAN-9910: one curated catalog page. Unknown trigger types are
        // dropped and each row is cut to its summary fields, as main read it.
        'core.pipeline.curated.list': async (
          { credentialGeneration, limit = 25, ...filters },
          ctx,
        ) => {
          const query = new URLSearchParams({ limit: String(limit) });
          for (const key of [
            'q',
            'category',
            'cursor',
            'triggerType',
            'scope',
          ] as const) {
            const value = filters[key];
            if (value) query.set(key, value);
          }
          const body = await fresh(
            ctx,
            credentialGeneration,
            '/curated?' + query.toString(),
          );
          const list = readCuratedPipelineListResponse(body);
          // An invalid page is the typed invalid-response failure.
          return parse(
            PipelineCuratedListResultSchema,
            list && {
              version: 1,
              data: list.data.map((row) =>
                Object.fromEntries(
                  CURATED_SUMMARY_FIELDS.map((field) => [field, row[field]]),
                ),
              ),
              nextCursor: list.nextCursor,
            },
          );
        },
        'core.pipeline.shared.get': async (
          { remoteId, credentialGeneration },
          ctx,
        ) => {
          const body = await readDetail(ctx, credentialGeneration, remoteId);
          return parse(PipelineSharedDetailSchema, body);
        },
        'core.pipeline.installPin.resolve': async (
          { remoteId, credentialGeneration },
          ctx,
        ): Promise<PipelineSharedInstallPinResolveResult> => {
          const { detail, target, pipelineContentHash, distributionMode } =
            await readPinTarget(ctx, credentialGeneration, remoteId);
          if (distributionMode !== 'package')
            return {
              status: 'pinned',
              ...target,
              installPin: { pipelineContentHash, distributionMode },
              rawPipeline: detail.rawPipeline,
            };
          const packageDigest = detail.package?.digest;
          if (!packageDigest) return { status: 'unpinnable', ...target };
          return {
            status: 'pinned',
            ...target,
            installPin: {
              pipelineContentHash,
              distributionMode,
              packageDigest,
            },
            rawPipeline: detail.rawPipeline,
          };
        },
        'core.pipeline.installPin.verify': async (
          { remoteId, installPin, credentialGeneration },
          ctx,
        ): Promise<PipelineSharedInstallPinVerifyResult> => {
          const { detail, target, pipelineContentHash, distributionMode } =
            await readPinTarget(ctx, credentialGeneration, remoteId);
          if (
            pipelineContentHash !== installPin.pipelineContentHash ||
            distributionMode !== installPin.distributionMode ||
            detail.package?.digest !== installPin.packageDigest
          )
            return { status: 'mismatch', ...target };
          if (installPin.distributionMode === 'package') {
            if (!installPin.packageDigest)
              return { status: 'unverifiable', ...target };
            if (
              !(await packageServesPin(
                ctx,
                credentialGeneration,
                remoteId,
                installPin.packageDigest,
                pipelineContentHash,
              ))
            )
              return { status: 'packageMismatch', ...target };
          }
          return { status: 'verified', ...target, installPin };
        },
      },
      instructions: {
        'core.pipeline.shared.create': async (
          { credentialGeneration, link, ...fields },
          ctx,
        ) => {
          delete fields._meta;
          if (link)
            requireLinkGrant(
              ctx,
              'filePath' in link
                ? PIPELINE_PROJECT_GRANTS.write
                : PIPELINE_GRANTS.write,
            );
          const created = parse(
            PipelineSharedDetailSchema,
            await fresh(ctx, credentialGeneration, '', {
              method: 'POST',
              body: fields,
            }),
          );
          if (link) {
            // Validate the hosted id before it can become a DELETE path.
            const remoteId = parse(
              PipelineSharedGetParamsSchema.shape.remoteId,
              created.id,
            );
            const { caller, lease } = ctx;
            await saveCreatedPipelineLink(
              {
                remoteId,
                accountId: created.createdBy.id,
                contentHash: created.contentHash,
                shareScope:
                  created.shareScope ?? fields.shareScope ?? 'private',
                sharedAt: created.updatedAt,
              },
              (remote) =>
                'filePath' in link
                  ? dispatcher().instruction(
                      'core.pipeline.project.shareLink.set',
                      { filePath: link.filePath, remote },
                      { caller, lease },
                    )
                  : settleDefinitionLink((metadata, signal) =>
                      dispatcher().instruction(
                        'core.pipeline.definition.remote.set',
                        {
                          scope: {},
                          source: 'user',
                          definitionId: link.definitionId,
                          remote,
                          _meta: metadata,
                        },
                        { caller, lease, metadata, signal },
                      ),
                    ),
              (id) =>
                send(
                  { ...ctx, signal: AbortSignal.timeout(15_000) },
                  credentialGeneration,
                  '/' + id,
                  { method: 'DELETE' },
                ),
            );
          }
          return created;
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
          { remoteId, credentialGeneration, clearLinks },
          ctx,
        ) => {
          if (clearLinks) {
            requireLinkGrant(ctx, PIPELINE_GRANTS.write);
            requireLinkGrant(ctx, PIPELINE_PROJECT_GRANTS.write);
          }
          try {
            if (clearLinks === 'ifMissing') {
              await readDetail(ctx, credentialGeneration, remoteId);
              throw new CanopyOperationError({
                kind: 'failed_precondition',
                code: 'core.pipeline.shared.failed',
                message: 'The workflow still exists. Refresh and try again.',
                details: { stillPresent: true },
                retry: { kind: 'never' },
              });
            }
            await send(ctx, credentialGeneration, '/' + remoteId, {
              method: 'DELETE',
            });
          } catch (error) {
            if (
              !clearLinks ||
              !(error instanceof CanopyOperationError) ||
              error.payload.code !== 'core.pipeline.shared.notFound' ||
              error.payload.message !== 'Workflow not found'
            )
              throw error;
          }
          if (clearLinks) {
            // Once Cloud has answered, settle both stores even on disconnect.
            const { caller, lease } = ctx;
            const results = await Promise.allSettled([
              settleDefinitionLink((metadata, signal) =>
                dispatcher().instruction(
                  'core.pipeline.definition.remote.clear',
                  { scope: {}, source: 'user', remoteId, _meta: metadata },
                  { caller, lease, metadata, signal },
                ),
              ),
              dispatcher().instruction(
                'core.pipeline.project.shareLink.clearByRemoteId',
                { remoteId },
                { caller, lease },
              ),
            ]);
            const failure = results.find(
              (result) => result.status === 'rejected',
            );
            if (failure)
              throw new CanopyOperationError({
                kind: 'failed_precondition',
                code: 'core.pipeline.shared.failed',
                message:
                  failure.reason instanceof CanopyOperationError
                    ? failure.reason.payload.message
                    : 'Failed to clear workflow share link.',
                details: { linkFailure: true, deletedRemoteId: remoteId },
                retry: { kind: 'never' },
              });
          }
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
