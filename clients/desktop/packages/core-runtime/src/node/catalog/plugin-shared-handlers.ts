import { randomUUID } from 'node:crypto';
import {
  CORE_CATALOG_PLUGIN_SHARED_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_PLUGIN_SHARED_QUERY_DEFINITIONS,
  PluginSharedListResultSchema,
  PluginSharedPublishToPublicResultSchema,
  PluginSharedSummarySchema,
  type CORE_CATALOG_PLUGIN_SHARED_OPERATIONS,
  type CORE_CATALOG_SKILL_SHARED_INSTRUCTION_DEFINITIONS,
  type CORE_CATALOG_SKILL_SHARED_QUERY_DEFINITIONS,
  type CanopyErrorKind,
  type CanopyJsonValue,
  type CanopyOperationCode,
  type CanopyRetryDirective,
  type PluginSharedCreateResult,
  type PluginSharedDeleteResult,
  type PluginSharedGetResult,
  type PluginSharedListResult,
  type PluginSharedPublishToPublicResult,
  type PluginSharedRevokePublicResult,
  type PluginSharedUpdateResult,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import type {
  CloudAccountRequestMethod,
  CloudAccountRequestPort,
  CloudAccountRequestRefusal,
  CloudAccountResponse,
} from '../cloud-account/request-port';

/*
 * CAN-9911 / CAN-6997: shared-plugin cloud CRUD on the core-daemon. Every
 * request reaches Canopy Cloud through `CloudAccountRequestPort` (which fences
 * credential generations, evicts on validated 401, blocks credential echoes,
 * and never exposes raw tokens to handlers).
 */

export interface SharedPluginCloudPort {
  readonly requests: CloudAccountRequestPort;
  readonly apiPrefix: string;
  /** Whose codes and wording failures carry; shared plugins by default. */
  readonly subject?: SharedCloudSubject;
}

/** The code prefix and noun a failure carries (CAN-9911 S2: skills too). */
export interface SharedCloudSubject {
  readonly code: `core.${string}`;
  readonly noun: string;
}

const PLUGIN: SharedCloudSubject = {
  code: 'core.catalog.plugin.shared',
  noun: 'plugin',
};

type Params = Record<string, unknown>;

const NEVER: CanopyRetryDirective = { kind: 'never' };
const MAX_SERVER_ERROR_MESSAGE_LENGTH = 400;
const MAX_SERVER_TOKEN_LENGTH = 128;
// Matches the protocol's list `etag`: visible ASCII, no edge spaces.
const ENTITY_TAG = /^[!-~](?:[ -~]*[!-~])?$/;

function fail(
  kind: CanopyErrorKind,
  message: string,
  options: {
    code?: CanopyOperationCode;
    retry?: CanopyRetryDirective;
    details?: Record<string, CanopyJsonValue>;
    cause?: unknown;
  } = {},
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind,
      message,
      retry: options.retry ?? NEVER,
      ...(options.code !== undefined ? { code: options.code } : {}),
      ...(options.details !== undefined ? { details: options.details } : {}),
    },
    options.cause,
  );
}

function boundedStringField(
  body: Record<string, unknown>,
  key: string,
  maxLength: number,
): string | undefined {
  const value = body[key];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, maxLength) : undefined;
}

interface ParsedServerError {
  readonly validated: boolean;
  readonly message?: string;
  readonly serverCode?: string;
  readonly serverReason?: string;
  readonly serverOrganizationId?: string;
}

function parseServerError(body: unknown): ParsedServerError {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { validated: false };
  }
  const record: Record<string, unknown> = { ...body };
  const nestedError =
    typeof record['error'] === 'object' &&
    record['error'] !== null &&
    !Array.isArray(record['error'])
      ? { ...record['error'] }
      : undefined;
  const message =
    boundedStringField(record, 'error', MAX_SERVER_ERROR_MESSAGE_LENGTH) ??
    (nestedError !== undefined
      ? boundedStringField(
          nestedError,
          'message',
          MAX_SERVER_ERROR_MESSAGE_LENGTH,
        )
      : undefined);
  if (message === undefined) {
    return { validated: false };
  }
  const serverCode =
    boundedStringField(record, 'code', MAX_SERVER_TOKEN_LENGTH) ??
    (nestedError !== undefined
      ? boundedStringField(nestedError, 'code', MAX_SERVER_TOKEN_LENGTH)
      : undefined);
  const serverReason =
    boundedStringField(record, 'reason', MAX_SERVER_TOKEN_LENGTH) ??
    (nestedError !== undefined
      ? boundedStringField(nestedError, 'reason', MAX_SERVER_TOKEN_LENGTH)
      : undefined);
  const serverOrganizationId =
    boundedStringField(record, 'organizationId', MAX_SERVER_TOKEN_LENGTH) ??
    (nestedError !== undefined
      ? boundedStringField(
          nestedError,
          'organizationId',
          MAX_SERVER_TOKEN_LENGTH,
        )
      : undefined);
  return {
    validated: true,
    message,
    ...(serverCode !== undefined ? { serverCode } : {}),
    ...(serverReason !== undefined ? { serverReason } : {}),
    ...(serverOrganizationId !== undefined ? { serverOrganizationId } : {}),
  };
}

function mapCloudStatus(
  response: CloudAccountResponse,
  parsed: ParsedServerError,
  retryable: boolean,
  { code, noun }: SharedCloudSubject,
): CanopyOperationError {
  const { status, requestId, retryAfterMs } = response;
  const required = (response.body as Record<string, unknown> | null)?.[
    'requiredPackageVersion'
  ];
  const details: Record<string, CanopyJsonValue> = {
    httpStatus: status,
    validatedServerError: parsed.validated,
    ...(parsed.serverCode !== undefined
      ? { serverCode: parsed.serverCode }
      : {}),
    ...(parsed.serverReason !== undefined
      ? { serverReason: parsed.serverReason }
      : {}),
    ...(parsed.serverOrganizationId !== undefined
      ? { serverOrganizationId: parsed.serverOrganizationId }
      : {}),
    ...(requestId !== undefined ? { requestId } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(parsed.validated && typeof required === 'number'
      ? { requiredPackageVersion: required }
      : {}),
  };
  const detail = parsed.message;

  // Non-JSON or envelope-less 4xx responses (gateways, captive portals) are not
  // authoritative auth/permission refusals: report as a connection failure.
  // Never retry them, reads included: Electron main's in-process cloud reads
  // retry only network failures and 502/503/504, never a 4xx (CAN-9911 P1-5).
  if (
    !parsed.validated &&
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    status !== 429
  ) {
    return fail('unavailable', 'Cloud service returned an invalid response.', {
      code: `${code}.cloudUnavailable`,
      details,
    });
  }

  if (status === 404) {
    return fail('not_found', detail ?? `The shared ${noun} was not found.`, {
      code: `${code}.notFound`,
      details,
    });
  }
  if (status === 401) {
    return fail(
      'unauthenticated',
      detail ?? `Cloud account authentication is required for shared ${noun}s.`,
      { code: `${code}.capabilityUnavailable`, details },
    );
  }
  if (status === 403) {
    return fail(
      'permission_denied',
      detail ?? `Cloud account not authorized for shared ${noun}s.`,
      { code: `${code}.capabilityUnavailable`, details },
    );
  }
  if (status === 409) {
    return fail(
      'conflict',
      detail ?? `The shared ${noun} changed on the cloud.`,
      { code: `${code}.invalidRequest`, details },
    );
  }
  if (status === 501) {
    return fail(
      'capability_unavailable',
      detail ?? `Shared ${noun}s are not supported on this server.`,
      { code: `${code}.capabilityUnavailable`, details },
    );
  }
  if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
    return fail(
      'invalid_argument',
      detail ?? 'The request was rejected by the cloud.',
      { code: `${code}.invalidRequest`, details },
    );
  }
  return fail(
    'unavailable',
    detail ?? 'Cloud service temporarily unavailable.',
    {
      code: `${code}.cloudUnavailable`,
      retry: retryable ? { kind: 'same_request' } : NEVER,
      details,
    },
  );
}

function mapPortRefusal(
  refusal: CloudAccountRequestRefusal,
  retryable: boolean,
  { code, noun }: SharedCloudSubject,
): CanopyOperationError {
  switch (refusal.reason) {
    case 'inactive':
    case 'no_cloud':
    case 'signed_out':
      return fail(
        'capability_unavailable',
        `No cloud account is provisioned for shared ${noun}s.`,
        { code: `${code}.hostUnattached` },
      );
    case 'account_mismatch':
      return fail(
        'failed_precondition',
        "The background service's cloud account is not the signed-in account.",
        { code: `${code}.accountMismatch` },
      );
    case 'session_expired':
      return fail(
        'unauthenticated',
        `Cloud account session has expired for shared ${noun}s.`,
        { code: `${code}.capabilityUnavailable` },
      );
    case 'rejected': {
      const parsed = parseServerError(refusal.body);
      const details: Record<string, CanopyJsonValue> = {
        httpStatus: 401,
        validatedServerError: parsed.validated,
        ...(parsed.serverCode !== undefined
          ? { serverCode: parsed.serverCode }
          : {}),
        ...(parsed.serverReason !== undefined
          ? { serverReason: parsed.serverReason }
          : {}),
        ...(parsed.serverOrganizationId !== undefined
          ? { serverOrganizationId: parsed.serverOrganizationId }
          : {}),
        ...(refusal.requestId !== undefined
          ? { requestId: refusal.requestId }
          : {}),
        ...(refusal.retryAfterMs !== undefined
          ? { retryAfterMs: refusal.retryAfterMs }
          : {}),
      };
      return fail(
        'unauthenticated',
        parsed.message ??
          `Cloud account authentication is required for shared ${noun}s.`,
        {
          code: `${code}.capabilityUnavailable`,
          details,
        },
      );
    }
    case 'invalid_response':
      return fail(
        'internal',
        `Cloud returned an invalid shared ${noun} response.`,
        { code: `${code}.failed` },
      );
    case 'path':
    case 'audience':
    case 'invalid_request':
      return fail('invalid_argument', `Invalid shared ${noun} request.`, {
        code: `${code}.invalidRequest`,
      });
    case 'revoked':
      return fail('unavailable', 'Cloud account session was closed.', {
        code: `${code}.cloudUnavailable`,
        retry: NEVER,
      });
    case 'unavailable':
    case 'source_failed':
    case 'stale':
      return fail(
        'unavailable',
        'Cloud account credential store is unavailable.',
        {
          code: `${code}.cloudUnavailable`,
          retry: retryable ? { kind: 'same_request' } : NEVER,
        },
      );
    case 'unreachable':
      // The port's own deadline stays distinct from a network failure.
      return refusal.timedOut
        ? fail('deadline_exceeded', 'Cloud request timed out.', {
            code: `${code}.cloudUnavailable`,
            retry: retryable ? { kind: 'same_request' } : NEVER,
          })
        : fail('unavailable', 'Cloud request failed.', {
            code: `${code}.cloudUnavailable`,
            retry: retryable ? { kind: 'same_request' } : NEVER,
          });
  }
}

export interface CloudResultSchema<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}

/** For the 204 ops: any 2xx body is discarded, as the in-process client does. */
export const DISCARD_BODY: CloudResultSchema<null> = {
  safeParse: () => ({ success: true, data: null }),
};

export interface CloudSendOptions {
  operation:
    | (typeof CORE_CATALOG_PLUGIN_SHARED_OPERATIONS)[number]
    | keyof typeof CORE_CATALOG_SKILL_SHARED_QUERY_DEFINITIONS
    | keyof typeof CORE_CATALOG_SKILL_SHARED_INSTRUCTION_DEFINITIONS;
  path: string;
  method?: CloudAccountRequestMethod;
  body?: unknown;
  signal?: AbortSignal;
  metadata?: CanopyHandlerContext['metadata'];
  retryable: boolean;
  ifNoneMatch?: string;
  headers?: Readonly<Record<string, string>>;
}

/**
 * Sends one signed cloud request through the CAN-6997 request port. Resolves
 * with a 2xx response, or a 304 when `ifNoneMatch` was sent; every refusal or
 * other status throws its typed error.
 */
export async function cloudSend(
  port: SharedPluginCloudPort,
  opts: CloudSendOptions,
): Promise<CloudAccountResponse> {
  const subject = port.subject ?? PLUGIN;
  const { code } = subject;
  const rawExpectedAccountId = opts.metadata?.expectedCloudAccountId;
  let expectedAccountId: string | undefined;
  if (rawExpectedAccountId !== undefined) {
    const trimmed = rawExpectedAccountId.trim();
    if (trimmed.length === 0) {
      throw fail(
        'failed_precondition',
        "The background service's cloud account is not the signed-in account.",
        { code: `${code}.accountMismatch` },
      );
    }
    expectedAccountId = trimmed;
  }
  let result: Awaited<ReturnType<CloudAccountRequestPort['request']>>;
  try {
    result = await port.requests.request({
      audience: {
        operation: opts.operation,
        key: randomUUID(),
      },
      path: opts.path,
      ...(opts.method !== undefined ? { method: opts.method } : {}),
      ...(opts.body !== undefined ? { body: opts.body } : {}),
      ...(opts.ifNoneMatch !== undefined
        ? { ifNoneMatch: opts.ifNoneMatch }
        : {}),
      ...(opts.headers !== undefined ? { headers: opts.headers } : {}),
      ...(expectedAccountId !== undefined ? { expectedAccountId } : {}),
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
      requireValidated401: true,
    });
  } catch (cause) {
    if (cause instanceof CanopyOperationError) throw cause;
    if (opts.signal?.aborted) {
      throw fail('cancelled', 'Cloud request was cancelled.', {
        code: `${code}.cloudUnavailable`,
        retry: NEVER,
        cause,
      });
    }
    throw fail('unavailable', 'Cloud request failed.', {
      code: `${code}.cloudUnavailable`,
      retry: opts.retryable ? { kind: 'same_request' } : NEVER,
      cause,
    });
  }
  if (result.kind === 'refused') {
    throw mapPortRefusal(result, opts.retryable, subject);
  }
  if (result.status === 304 && opts.ifNoneMatch !== undefined) {
    return result;
  }
  if (result.status < 200 || result.status > 299) {
    const parsed = parseServerError(result.body);
    throw mapCloudStatus(result, parsed, opts.retryable, subject);
  }
  return result;
}

export function parseCloudResult<T>(
  response: CloudAccountResponse,
  result: CloudResultSchema<T>,
  { code, noun }: SharedCloudSubject = PLUGIN,
): T {
  const parsed = result.safeParse(response.body);
  if (!parsed.success) {
    // A 2xx body that breaks the op's result contract is a typed failure,
    // never a pass-through. The cloud request was sent (httpStatus says so).
    throw fail(
      'internal',
      `Cloud returned an invalid shared ${noun} response.`,
      {
        code: `${code}.failed`,
        details: {
          httpStatus: response.status,
          invalidCloudResult: true,
          ...(response.requestId !== undefined
            ? { requestId: response.requestId }
            : {}),
        },
      },
    );
  }
  return parsed.data;
}

export async function cloudRequest<T>(
  port: SharedPluginCloudPort,
  opts: CloudSendOptions & {
    /** The op's result contract for a 2xx body. */
    result: CloudResultSchema<T>;
  },
): Promise<T> {
  return parseCloudResult(
    await cloudSend(port, opts),
    opts.result,
    port.subject,
  );
}

function pluginPath(port: SharedPluginCloudPort, remoteId: string): string {
  if (
    remoteId.length === 0 ||
    remoteId === '.' ||
    remoteId === '..' ||
    remoteId.includes('/') ||
    remoteId.includes('\\')
  ) {
    throw fail('invalid_argument', 'Invalid shared plugin identifier.', {
      code: 'core.catalog.plugin.shared.invalidRequest',
    });
  }
  return `${port.apiPrefix}/plugins/${encodeURIComponent(remoteId)}`;
}

function pluginBody(params: Params): Record<string, unknown> {
  return {
    ref: params['ref'],
    name: params['name'],
    ...(params['description'] !== undefined
      ? { description: params['description'] }
      : {}),
    ...(params['shareScope'] !== undefined
      ? { shareScope: params['shareScope'] }
      : {}),
    ...(params['teamId'] !== undefined ? { teamId: params['teamId'] } : {}),
    ...(params['organizationId'] !== undefined
      ? { organizationId: params['organizationId'] }
      : {}),
  };
}

export function createCoreCatalogPluginSharedModule(
  port: SharedPluginCloudPort,
): RuntimeModule {
  async function listHandler(
    params: Params,
    context: CanopyHandlerContext,
  ): Promise<PluginSharedListResult> {
    const url = new URL(`${port.apiPrefix}/plugins`, 'http://x');
    if (typeof params['createdBy'] === 'string')
      url.searchParams.set('createdBy', params['createdBy']);
    if (typeof params['query'] === 'string' && params['query'].length > 0)
      url.searchParams.set('q', params['query']);
    if (typeof params['shareScope'] === 'string')
      url.searchParams.set('shareScope', params['shareScope']);
    if (typeof params['organizationId'] === 'string')
      url.searchParams.set('organizationId', params['organizationId']);
    const path = url.pathname + url.search;
    const ifNoneMatch =
      typeof params['ifNoneMatch'] === 'string'
        ? params['ifNoneMatch']
        : undefined;
    const response = await cloudSend(port, {
      operation: 'core.catalog.plugin.shared.list',
      path,
      signal: context.signal,
      metadata: context.metadata,
      retryable: true,
      ...(ifNoneMatch !== undefined ? { ifNoneMatch } : {}),
    });
    // 304 only comes back when the caller sent its cached ETag: the caller
    // keeps its cached rows, as main's in-process conditional read does.
    if (response.status === 304) return { notModified: true };
    const page = parseCloudResult(response, PluginSharedListResultSchema);
    const etag = response.etag;
    return {
      data: page.data,
      etag:
        etag !== undefined && etag.length <= 512 && ENTITY_TAG.test(etag)
          ? etag
          : null,
    };
  }

  async function getHandler(
    params: Params,
    context: CanopyHandlerContext,
  ): Promise<PluginSharedGetResult> {
    const remoteId = String(params['remoteId']);
    return cloudRequest(port, {
      operation: 'core.catalog.plugin.shared.get',
      path: pluginPath(port, remoteId),
      signal: context.signal,
      metadata: context.metadata,
      retryable: true,
      result: PluginSharedSummarySchema,
    });
  }

  async function createHandler(
    params: Params,
    context: CanopyHandlerContext,
  ): Promise<PluginSharedCreateResult> {
    return cloudRequest(port, {
      operation: 'core.catalog.plugin.shared.create',
      path: `${port.apiPrefix}/plugins`,
      method: 'POST',
      body: pluginBody(params),
      signal: context.signal,
      metadata: context.metadata,
      retryable: false,
      result: PluginSharedSummarySchema,
    });
  }

  async function updateHandler(
    params: Params,
    context: CanopyHandlerContext,
  ): Promise<PluginSharedUpdateResult> {
    const remoteId = String(params['remoteId']);
    return cloudRequest(port, {
      operation: 'core.catalog.plugin.shared.update',
      path: pluginPath(port, remoteId),
      method: 'PUT',
      body: pluginBody(params),
      signal: context.signal,
      metadata: context.metadata,
      retryable: false,
      result: PluginSharedSummarySchema,
    });
  }

  async function deleteHandler(
    params: Params,
    context: CanopyHandlerContext,
  ): Promise<PluginSharedDeleteResult> {
    const remoteId = String(params['remoteId']);
    return cloudRequest(port, {
      operation: 'core.catalog.plugin.shared.delete',
      path: pluginPath(port, remoteId),
      method: 'DELETE',
      signal: context.signal,
      metadata: context.metadata,
      retryable: false,
      result: DISCARD_BODY,
    });
  }

  async function publishToPublicHandler(
    params: Params,
    context: CanopyHandlerContext,
  ): Promise<PluginSharedPublishToPublicResult> {
    const remoteId = String(params['remoteId']);
    return cloudRequest(port, {
      operation: 'core.catalog.plugin.shared.publishToPublic',
      path: `${pluginPath(port, remoteId)}/public-share`,
      method: 'POST',
      signal: context.signal,
      metadata: context.metadata,
      retryable: false,
      result: PluginSharedPublishToPublicResultSchema,
    });
  }

  async function revokePublicHandler(
    params: Params,
    context: CanopyHandlerContext,
  ): Promise<PluginSharedRevokePublicResult> {
    const remoteId = String(params['remoteId']);
    return cloudRequest(port, {
      operation: 'core.catalog.plugin.shared.revokePublic',
      path: `${pluginPath(port, remoteId)}/public-share`,
      method: 'DELETE',
      signal: context.signal,
      metadata: context.metadata,
      retryable: false,
      result: DISCARD_BODY,
    });
  }

  return defineRuntimeModule({
    name: 'core.catalog.plugin.shared',
    plane: 'core',
    definitions: {
      queries: CORE_CATALOG_PLUGIN_SHARED_QUERY_DEFINITIONS,
      instructions: CORE_CATALOG_PLUGIN_SHARED_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.catalog.plugin.shared.list': listHandler,
        'core.catalog.plugin.shared.get': getHandler,
      },
      instructions: {
        'core.catalog.plugin.shared.create': createHandler,
        'core.catalog.plugin.shared.update': updateHandler,
        'core.catalog.plugin.shared.delete': deleteHandler,
        'core.catalog.plugin.shared.publishToPublic': publishToPublicHandler,
        'core.catalog.plugin.shared.revokePublic': revokePublicHandler,
      },
      streams: {},
    },
  });
}
