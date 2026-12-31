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

/*
 * CAN-9911 T04: hosted Collection sharing on the core. Each op makes its
 * hosted call with the core's own cloud account credential; create, update
 * and delete then change the source Collection's author-side link through
 * the core's one Collection store queue (T02) in the same call, so a reply
 * the caller never receives still leaves the link matching the share.
 * Electron main decides authorization before it sends.
 */

export interface CollectionSharedCloudResponse {
  readonly status: number;
  readonly body: unknown;
  readonly requestId?: string;
  readonly retryAfterMs?: number;
  readonly etag?: string;
  /** The server's `Date` header, for matching a landed create in a list. */
  readonly serverTimeMs?: number;
  /**
   * `landed` only: a 2xx whose body could not be read (dropped mid-body,
   * timed out, not JSON). The write has still happened.
   */
  readonly unreadable?: true;
  /** `landed` or `compact` only: the body's large top-level members were left out. */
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
    /**
     * A write whose 2xx means it has happened: its reply is never refused for
     * its size (oversize keeps only the small top-level members) and an
     * unreadable one comes back `unreadable` instead of throwing.
     */
    landed?: boolean;
    /**
     * A detail read: a reply past the memory bound keeps only its small
     * top-level members and the Collection document (`compacted`) instead of
     * being refused; one that cannot be compacted is still refused.
     */
    compact?: boolean;
  }): Promise<CollectionSharedCloudResponse>;
}

/** The store members the share ops use: the same queue T02's ops write through. */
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
/** Bounds the removal of a share whose link failed (it ignores the caller's signal). */
const CLEANUP_TIMEOUT_MS = 30_000;
/** How many of the account's newest matching shares a recovery reads. */
const RECOVERY_PAGE = 100;
/** Clock slack around a landed create when matching it in a list. */
const RECOVERY_SLACK_MS = 2_000;
/** The same without the server's clock (`Date` header missing). */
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

/** The cloud's error envelope, bounded; a body without a message is not one. */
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
  // A 4xx without the cloud's envelope (a gateway, a captive portal) is not an
  // authoritative refusal: a connection failure, never retried.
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
  /** One signed request: a 2xx (or a 304 for a sent ETag); anything else throws. */
  async function send(
    context: CanopyHandlerContext,
    read: boolean,
    path: string,
    init: {
      method?: string;
      body?: unknown;
      ifNoneMatch?: string;
      headers?: Readonly<Record<string, string>>;
      /** Replaces the caller's signal (a cleanup that must outlive the caller). */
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
    // Before any cloud call: never act under an account the caller did not expect.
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
      // A cleanup on its own signal fails as a timeout or outage, never as
      // the caller's cancellation.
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
      // Reads retry what main's in-process reads retry: 408, 429 and 5xx.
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
    // A 2xx body that breaks the contract is a typed failure, never passed on.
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
  // The protocol pins the id to [A-Za-z0-9-]; encoding keeps the path whole anyway.
  const sharePath = (id: string): string => `${base}/${encodeURIComponent(id)}`;

  function writeBody(
    params: CatalogCollectionSharedCreateParams,
  ): Record<string, unknown> {
    // The same body the in-process client sends: the local source never leaves.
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
      // CAN-10044 rule C2: main's reviewed pins, verbatim; the cloud checks them.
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

  /**
   * A landed create whose reply could not be read: the account's one share
   * with the document's name created inside the request's window, from a
   * bounded list read on its own signal, or `undefined` when no single share
   * matches.
   */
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

  /**
   * A landed write's result: one without the canonical `collection` document
   * (a reply compacted past it, or a create recovered from a list row, which
   * never carries it) is marked a receipt, never handed back as a detail
   * callers would hydrate from.
   */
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

  /** Link the source to the landed share; `false` when it could not be stored. */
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
      // No caller signal: the share has landed, so its link is stored even
      // when the caller has gone (a lost reply).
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
    // CAN-10044: create and update take `pluginPins` from revision 2.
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
          // The detail read speaks the newest package version and steps down
          // once when the server asks, as main's in-process read does.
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
          // A detail past the memory bound opens from its canonical document
          // and the bytes its hash covers; without either it is refused,
          // never a detail missing them. The skill texts left out are marked,
          // so no caller takes the detail as complete.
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
          // The share exists from here on: a reply too large to keep whole
          // still carries its identity, and one that cannot be read at all is
          // found again by a bounded list read, then linked (or removed).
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
          // The share is removed again so nothing stays published unlinked. A
          // failed removal reports the removal's own failure, as main did.
          // The removal runs on its own bounded signal, never the caller's: a
          // caller that has gone must not leave the share published unlinked.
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
          // A source-less update has no link to keep: a bad reply is typed.
          if (!params.sourceCollectionId)
            return written(
              parse(reply, CatalogCollectionSharedSummarySchema),
              false,
            );
          const read = reply.unreadable
            ? undefined
            : CatalogCollectionSharedSummarySchema.safeParse(reply.body);
          // The update has landed; a reply that names no share leaves the
          // existing link (same share id) for the next refresh to correct.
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
          // The update has landed; only its local link failed.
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
          // The share is gone: clear every local link to it, even when the
          // caller has gone.
          let cleared: { count: number; inventoryChanged: boolean };
          try {
            cleared = await links.clearRemoteByRemoteId(collectionId);
          } catch (cause) {
            // Reported without the store's message, which can carry a host path.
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
