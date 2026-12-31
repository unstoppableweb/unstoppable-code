import {
  CORE_CATALOG_COLLECTION_SHARED_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_COLLECTION_SHARED_QUERY_DEFINITIONS,
  CORE_CATALOG_COLLECTION_SHARED_SCHEMA_REVISIONS,
  CatalogCollectionSharedPublishResultSchema,
  CatalogCollectionSharedSummarySchema,
  type CanopyErrorKind,
  type CanopyJsonValue,
  type CanopyRetryDirective,
  type CatalogCollectionSharedCreateParams,
  type CatalogCollectionSharedErrorCode,
  type CatalogCollectionSharedListParams,
  type CatalogCollectionSharedUpdateParams,
  type CatalogCollectionSharedWriteResult,
} from '@canopy/protocol/canopy-core';
import {
  PIPELINE_PACKAGE_CLIENT_VERSION,
  PIPELINE_PACKAGE_VERSION_HEADER,
} from '@canopy/protocol/pipelines';
import type { ShareRemoteMetadata } from '@canopy/protocol/sharing';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import type { CloudAccountAuthority } from '../cloud-account/authority';
import { assertExpectedCloudAccount } from '../cloud-account/expected-account';
import { hasCloudAccountCredential } from '../cloud-account/record';
import type { CollectionStore } from './collection-store';

export interface CollectionSharedCloudResponse {
  readonly status: number;
  readonly body: unknown;
  readonly requestId?: string;
  readonly retryAfterMs?: number;
  readonly etag?: string;
  readonly serverTimeMs?: number;
  readonly unreadable?: true;
  readonly compacted?: true;
}

export interface CollectionSharedCloudPort {
  readonly authority: CloudAccountAuthority;
  readonly apiPrefix: string;
  request(input: {
    apiKey: string;
    path: string;
    method?: string;
    body?: unknown;
    signal?: AbortSignal;
    ifNoneMatch?: string;
    headers?: Readonly<Record<string, string>>;
    landed?: boolean;
    compact?: boolean;
  }): Promise<CollectionSharedCloudResponse>;
}

export type CollectionSharedLinkStore = Pick<
  CollectionStore,
  'setRemote' | 'clearRemoteByRemoteId'
>;

type Code = CatalogCollectionSharedErrorCode;
const NEVER: CanopyRetryDirective = { kind: 'never' };
const SAME: CanopyRetryDirective = { kind: 'same_request' };
const MAX_MESSAGE = 400;
const MAX_TOKEN = 128;
const ENTITY_TAG = /^[!-~](?:[ -~]*[!-~])?$/;
const LINK_FAILED = 'Failed to store Collection share link.';
const CLEANUP_TIMEOUT_MS = 30_000;
const RECOVERY_PAGE = 100;
const RECOVERY_SLACK_MS = 2_000;
const RECOVERY_LOCAL_SLACK_MS = 5 * 60_000;

function fail(
  kind: CanopyErrorKind,
  code: Code,
  message: string,
  options: {
    retry?: CanopyRetryDirective;
    details?: Record<string, CanopyJsonValue>;
    cause?: unknown;
  } = {},
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind,
      code,
      message,
      retry: options.retry ?? NEVER,
      ...(options.details !== undefined ? { details: options.details } : {}),
    },
    options.cause,
  );
}

function field(
  record: Record<string, unknown> | undefined,
  key: string,
  max: number,
): string | undefined {
  const value = record?.[key];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, max) : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? { ...value }
    : undefined;
}

function cloudError(
  response: CollectionSharedCloudResponse,
): CanopyOperationError {
  const { status, requestId, retryAfterMs } = response;
  const body = asRecord(response.body);
  const nested = asRecord(body?.['error']);
  const pick = (key: string): string | undefined =>
    field(body, key, MAX_TOKEN) ?? field(nested, key, MAX_TOKEN);
  const message =
    field(body, 'error', MAX_MESSAGE) ?? field(nested, 'message', MAX_MESSAGE);
  const validated = message !== undefined;
  const serverCode = validated ? pick('code') : undefined;
  const serverReason = validated ? pick('reason') : undefined;
  const serverOrganizationId = validated ? pick('organizationId') : undefined;
  const required = body?.['requiredPackageVersion'];
  const details: Record<string, CanopyJsonValue> = {
    httpStatus: status,
    validatedServerError: validated,
    ...(serverCode !== undefined ? { serverCode } : {}),
    ...(serverReason !== undefined ? { serverReason } : {}),
    ...(serverOrganizationId !== undefined ? { serverOrganizationId } : {}),
    ...(requestId !== undefined ? { requestId } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(validated &&
    typeof required === 'number' &&
    Number.isSafeInteger(required) &&
    required > 0
      ? { requiredPackageVersion: required }
      : {}),
  };
  const client =
    status >= 400 && status < 500 && status !== 408 && status !== 429;
  if (!validated && client)
    return fail(
      'unavailable',
      'core.catalog.collection.shared.cloudUnavailable',
      'Cloud service returned an invalid response.',
      { details },
    );
  if (status === 404)
    return fail(
      'not_found',
      'core.catalog.collection.shared.notFound',
      message ?? 'The shared Collection was not found.',
      { details },
    );
  if (status === 401)
    return fail(
      'unauthenticated',
      'core.catalog.collection.shared.capabilityUnavailable',
      message ?? 'Cloud account authentication is required for Collections.',
      { details },
    );
  if (status === 403)
    return fail(
      'permission_denied',
      'core.catalog.collection.shared.capabilityUnavailable',
      message ?? 'Cloud account not authorized for this Collection.',
      { details },
    );
  if (status === 409)
    return fail(
      'conflict',
      'core.catalog.collection.shared.conflict',
      message ?? 'The shared Collection changed on the cloud.',
      { details },
    );
  if (status === 501)
    return fail(
      'capability_unavailable',
      'core.catalog.collection.shared.capabilityUnavailable',
      message ?? 'Shared Collections are not supported on this server.',
      { details },
    );
  if (client)
    return fail(
      'invalid_argument',
      'core.catalog.collection.shared.invalidRequest',
      message ?? 'The request was rejected by the cloud.',
      { details },
    );
  return fail(
    'unavailable',
    'core.catalog.collection.shared.cloudUnavailable',
    message ?? 'Cloud service temporarily unavailable.',
    { details },
  );
}

interface CloudResultSchema<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}

export function createCoreCatalogCollectionSharedModule(
  port: CollectionSharedCloudPort,
  links: CollectionSharedLinkStore,
): RuntimeModule {
  async function send(
    context: CanopyHandlerContext,
    read: boolean,
    path: string,
    init: {
      method?: string;
      body?: unknown;
      ifNoneMatch?: string;
      headers?: Readonly<Record<string, string>>;
      signal?: AbortSignal;
      landed?: boolean;
      compact?: boolean;
    } = {},
  ): Promise<CollectionSharedCloudResponse> {
    const signal = init.signal ?? context.signal;
    const probe = port.authority.beginProbe();
    const auth = await port.authority.read();
    if (auth.kind === 'unavailable')
      throw fail(
        'unavailable',
        'core.catalog.collection.shared.cloudUnavailable',
        'Cloud account credential store is unavailable.',
        { retry: read ? SAME : NEVER },
      );
    if (auth.kind !== 'ok' || !hasCloudAccountCredential(auth.record))
      throw fail(
        'capability_unavailable',
        'core.catalog.collection.shared.hostUnattached',
        'No cloud account is provisioned for shared Collections.',
      );
    if (auth.sessionExpired)
      throw fail(
        'unauthenticated',
        'core.catalog.collection.shared.capabilityUnavailable',
        'Cloud account session has expired for shared Collections.',
      );
    assertExpectedCloudAccount(
      context.metadata,
      auth.record.accountId,
      'core.catalog.collection.shared.accountMismatch',
    );
    let response: CollectionSharedCloudResponse;
    try {
      response = await port.request({
        apiKey: auth.record.apiKey,
        path,
        ...init,
        signal,
      });
    } catch (cause) {
      if (cause instanceof CanopyOperationError) throw cause;
      const code = 'core.catalog.collection.shared.cloudUnavailable';
      if (signal === context.signal && signal.aborted)
        throw fail('cancelled', code, 'Cloud request was cancelled.', {
          cause,
        });
      throw fail(
        cause instanceof Error && cause.name === 'TimeoutError'
          ? 'deadline_exceeded'
          : 'unavailable',
        code,
        'Cloud request failed.',
        { retry: read ? SAME : NEVER, cause },
      );
    }
    if (response.status === 304 && init.ifNoneMatch !== undefined)
      return response;
    if (response.status < 200 || response.status > 299) {
      const error = cloudError(response);
      const { details } = error.payload;
      if (
        response.status === 401 &&
        typeof details === 'object' &&
        details !== null &&
        !Array.isArray(details) &&
        details['validatedServerError'] === true
      )
        await port.authority
          .recordCredentialRejected(
            auth.credentialGeneration,
            'rejected',
            probe,
          )
          .catch(() => undefined);
      const { status } = response;
      if (read && (status >= 500 || status === 408 || status === 429))
        throw new CanopyOperationError(
          { ...error.payload, retry: SAME },
          error,
        );
      throw error;
    }
    return response;
  }

  function parse<T>(
    response: CollectionSharedCloudResponse,
    schema: CloudResultSchema<T>,
  ): T {
    const parsed = schema.safeParse(response.body);
    if (parsed.success) return parsed.data;
    throw fail(
      'internal',
      'core.catalog.collection.shared.failed',
      'Cloud returned an invalid shared Collection response.',
      {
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

  const base = `${port.apiPrefix}/collections`;
  const sharePath = (id: string): string => `${base}/${encodeURIComponent(id)}`;

  function writeBody(
    params: CatalogCollectionSharedCreateParams,
  ): Record<string, unknown> {
    return {
      rawCollection: params.rawCollection,
      ...(params.customSkills ? { customSkills: params.customSkills } : {}),
      ...(params.shareScope !== undefined
        ? { shareScope: params.shareScope }
        : {}),
      ...(params.shareScope === 'team' && params.teamId
        ? { teamId: params.teamId }
        : {}),
      ...(params.shareScope === 'organization' && params.organizationId
        ? { organizationId: params.organizationId }
        : {}),
      ...(params.capabilityPackage !== undefined
        ? { capabilityPackage: params.capabilityPackage }
        : {}),
      ...(params.committedPackageUploadId !== undefined
        ? { committedPackageUploadId: params.committedPackageUploadId }
        : {}),
      ...(params.pluginPins !== undefined
        ? { pluginPins: params.pluginPins }
        : {}),
    };
  }

  type Detail = ReturnType<typeof CatalogCollectionSharedSummarySchema.parse>;

  function parsePage(value: unknown):
    | {
        success: true;
        data: { collections: Detail[]; nextCursor: string | null };
      }
    | { success: false } {
    const body = asRecord(value);
    const rows = body?.['collections'];
    if (!Array.isArray(rows)) return { success: false };
    const collections: Detail[] = [];
    for (const row of rows) {
      const parsed = CatalogCollectionSharedSummarySchema.safeParse(row);
      if (!parsed.success) return { success: false };
      collections.push(parsed.data);
    }
    const next = body?.['nextCursor'];
    if (next !== undefined && next !== null && typeof next !== 'string')
      return { success: false };
    return {
      success: true,
      data: { collections, nextCursor: next ? next : null },
    };
  }

  async function recoverCreated(
    context: CanopyHandlerContext,
    rawCollection: string,
    sentAtMs: number,
    reply: CollectionSharedCloudResponse,
  ): Promise<Detail | undefined> {
    let name: string | undefined;
    try {
      name = field(asRecord(JSON.parse(rawCollection)), 'name', 256);
    } catch {
      return undefined;
    }
    if (name === undefined) return undefined;
    const elapsed = Date.now() - sentAtMs;
    const [from, to] =
      reply.serverTimeMs !== undefined
        ? [
            reply.serverTimeMs - elapsed - RECOVERY_SLACK_MS,
            reply.serverTimeMs + RECOVERY_SLACK_MS,
          ]
        : [
            sentAtMs - RECOVERY_LOCAL_SLACK_MS,
            Date.now() + RECOVERY_LOCAL_SLACK_MS,
          ];
    const search = new URLSearchParams({
      limit: String(RECOVERY_PAGE),
      q: name,
      createdBy: 'me',
    });
    let page: { collections: Detail[] };
    try {
      page = parse(
        await send(context, true, `${base}?${search.toString()}`, {
          signal: AbortSignal.timeout(CLEANUP_TIMEOUT_MS),
        }),
        { safeParse: parsePage },
      );
    } catch {
      return undefined;
    }
    const matches = page.collections.filter((row) => {
      const createdAt =
        typeof row['createdAt'] === 'string'
          ? Date.parse(row['createdAt'])
          : Number.NaN;
      return (
        row['name'] === name &&
        Number.isFinite(createdAt) &&
        createdAt >= from &&
        createdAt <= to
      );
    });
    return matches.length === 1 ? matches[0] : undefined;
  }

  function written(
    detail: Detail,
    inventoryChanged: boolean,
  ): CatalogCollectionSharedWriteResult {
    const document = asRecord(detail['collection']);
    const omitted = document === undefined || !Array.isArray(document['items']);
    return {
      collection: detail,
      inventoryChanged,
      ...(omitted ? { detailOmitted: true as const } : {}),
    };
  }

  async function storeShareLink(
    sourceCollectionId: string,
    detail: Detail,
  ): Promise<{ stored: boolean; inventoryChanged: boolean }> {
    const remote: ShareRemoteMetadata = {
      accountId: detail.createdBy.id,
      remoteId: detail.id,
      contentHash: detail.contentHash,
      shareScope: detail.shareScope,
      sharedAt: detail.updatedAt,
    };
    try {
      const set = await links.setRemote(sourceCollectionId, remote);
      return { stored: set.found, inventoryChanged: set.inventoryChanged };
    } catch {
      return { stored: false, inventoryChanged: false };
    }
  }

  return defineRuntimeModule({
    name: 'core.catalog.collection.shared',
    plane: 'core',
    definitions: {
      queries: CORE_CATALOG_COLLECTION_SHARED_QUERY_DEFINITIONS,
      instructions: CORE_CATALOG_COLLECTION_SHARED_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    schemaRevisions: CORE_CATALOG_COLLECTION_SHARED_SCHEMA_REVISIONS,
    handlers: {
      queries: {
        'core.catalog.collection.shared.list': async (
          params: CatalogCollectionSharedListParams,
          context: CanopyHandlerContext,
        ) => {
          const search = new URLSearchParams();
          if (params.limit !== undefined)
            search.set('limit', String(params.limit));
          if (params.cursor) search.set('cursor', params.cursor);
          if (params.query) search.set('q', params.query);
          if (params.createdBy) search.set('createdBy', params.createdBy);
          if (params.shareScope) search.set('shareScope', params.shareScope);
          if (params.organizationId)
            search.set('organizationId', params.organizationId);
          const suffix = search.size > 0 ? `?${search.toString()}` : '';
          const response = await send(context, true, `${base}${suffix}`, {
            ...(params.ifNoneMatch !== undefined
              ? { ifNoneMatch: params.ifNoneMatch }
              : {}),
          });
          if (response.status === 304) return { notModified: true as const };
          const page = parse(response, { safeParse: parsePage });
          const { etag } = response;
          return {
            ...page,
            etag:
              etag !== undefined && etag.length <= 512 && ENTITY_TAG.test(etag)
                ? etag
                : null,
          };
        },
        'core.catalog.collection.shared.get': async (
          { collectionId }: { collectionId: string },
          context: CanopyHandlerContext,
        ) => {
          const read = (
            version: number,
          ): Promise<CollectionSharedCloudResponse> =>
            send(context, true, sharePath(collectionId), {
              headers: { [PIPELINE_PACKAGE_VERSION_HEADER]: String(version) },
              compact: true,
            });
          let response: CollectionSharedCloudResponse;
          try {
            response = await read(PIPELINE_PACKAGE_CLIENT_VERSION);
          } catch (error) {
            const details: Record<string, unknown> | undefined =
              error instanceof CanopyOperationError
                ? asRecord(error.payload.details)
                : undefined;
            const required = details?.['requiredPackageVersion'];
            if (
              details?.['httpStatus'] !== 426 ||
              details['serverCode'] !==
                'pipeline_package_client_upgrade_required' ||
              typeof required !== 'number' ||
              required >= PIPELINE_PACKAGE_CLIENT_VERSION
            )
              throw error;
            response = await read(required);
          }
          const detail = parse(response, CatalogCollectionSharedSummarySchema);
          if (response.compacted !== true) return detail;
          const document = asRecord(detail['collection']);
          if (
            document === undefined ||
            !Array.isArray(document['items']) ||
            typeof detail['rawCollection'] !== 'string'
          )
            throw fail(
              'internal',
              'core.catalog.collection.shared.failed',
              'Cloud response for shared Collections exceeded size limit.',
              {
                details: {
                  httpStatus: response.status,
                  ...(response.requestId !== undefined
                    ? { requestId: response.requestId }
                    : {}),
                },
              },
            );
          return 'customSkills' in detail
            ? detail
            : { ...detail, customSkillsOmitted: true as const };
        },
      },
      instructions: {
        'core.catalog.collection.shared.create': async (
          params: CatalogCollectionSharedCreateParams,
          context: CanopyHandlerContext,
        ) => {
          const sentAtMs = Date.now();
          const reply = await send(context, false, base, {
            method: 'POST',
            body: writeBody(params),
            landed: true,
          });
          const read = reply.unreadable
            ? undefined
            : CatalogCollectionSharedSummarySchema.safeParse(reply.body);
          const detail =
            read?.success === true
              ? read.data
              : await recoverCreated(
                  context,
                  params.rawCollection,
                  sentAtMs,
                  reply,
                );
          if (detail === undefined)
            throw fail(
              'internal',
              'core.catalog.collection.shared.failed',
              'Cloud returned an unreadable shared Collection response.',
              {
                details: {
                  httpStatus: reply.status,
                  invalidCloudResult: true,
                  shareCreated: true,
                  ...(reply.requestId !== undefined
                    ? { requestId: reply.requestId }
                    : {}),
                },
              },
            );
          if (!params.sourceCollectionId) return written(detail, false);
          const linked = await storeShareLink(
            params.sourceCollectionId,
            detail,
          );
          if (linked.stored) return written(detail, linked.inventoryChanged);
          await send(context, false, sharePath(detail.id), {
            method: 'DELETE',
            signal: AbortSignal.timeout(CLEANUP_TIMEOUT_MS),
          });
          throw fail(
            'internal',
            'core.catalog.collection.shared.linkFailed',
            LINK_FAILED,
            { details: { shareRemoved: true } },
          );
        },
        'core.catalog.collection.shared.update': async (
          params: CatalogCollectionSharedUpdateParams,
          context: CanopyHandlerContext,
        ) => {
          const reply = await send(
            context,
            false,
            sharePath(params.collectionId),
            {
              method: 'PUT',
              body: {
                ...writeBody(params),
                ...(params.expectedContentHash
                  ? { expectedContentHash: params.expectedContentHash }
                  : {}),
              },
              landed: true,
            },
          );
          if (!params.sourceCollectionId)
            return written(
              parse(reply, CatalogCollectionSharedSummarySchema),
              false,
            );
          const read = reply.unreadable
            ? undefined
            : CatalogCollectionSharedSummarySchema.safeParse(reply.body);
          if (read?.success !== true)
            throw fail(
              'internal',
              'core.catalog.collection.shared.linkFailed',
              LINK_FAILED,
              {
                details: {
                  shareRemoved: false,
                  httpStatus: reply.status,
                  invalidCloudResult: true,
                },
              },
            );
          const detail = read.data;
          const linked = await storeShareLink(
            params.sourceCollectionId,
            detail,
          );
          if (linked.stored) return written(detail, linked.inventoryChanged);
          throw fail(
            'internal',
            'core.catalog.collection.shared.linkFailed',
            LINK_FAILED,
            { details: { shareRemoved: false } },
          );
        },
        'core.catalog.collection.shared.delete': async (
          { collectionId }: { collectionId: string },
          context: CanopyHandlerContext,
        ) => {
          await send(context, false, sharePath(collectionId), {
            method: 'DELETE',
          });
          let cleared: { count: number; inventoryChanged: boolean };
          try {
            cleared = await links.clearRemoteByRemoteId(collectionId);
          } catch (cause) {
            throw fail(
              'internal',
              'core.catalog.collection.shared.linkFailed',
              'Failed to clear Collection share links.',
              { details: { shareRemoved: true }, cause },
            );
          }
          return {
            clearedLinks: cleared.count,
            inventoryChanged: cleared.inventoryChanged,
          };
        },
        'core.catalog.collection.shared.publishToPublic': async (
          { collectionId }: { collectionId: string },
          context: CanopyHandlerContext,
        ) =>
          parse(
            await send(
              context,
              false,
              `${sharePath(collectionId)}/public-share`,
              {
                method: 'POST',
              },
            ),
            CatalogCollectionSharedPublishResultSchema,
          ),
        'core.catalog.collection.shared.revokePublic': async (
          { collectionId }: { collectionId: string },
          context: CanopyHandlerContext,
        ) => {
          await send(
            context,
            false,
            `${sharePath(collectionId)}/public-share`,
            {
              method: 'DELETE',
            },
          );
          return null;
        },
      },
      streams: {},
    },
  });
}
