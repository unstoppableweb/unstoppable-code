import { randomUUID } from 'node:crypto';
import {
  buildShareablePluginRef,
  equivalentShareablePluginRefKeys,
  getShareablePluginRefKey,
  normalizePinnedShareablePluginRef,
  withReviewedRevision,
  type PinnedShareablePluginRef,
} from '@canopy/protocol/plugins';
import {
  PIPELINE_PACKAGE_CLIENT_VERSION,
  PIPELINE_PACKAGE_VERSION_HEADER,
} from '@canopy/protocol/pipelines';
import { publicShareSnapshotApiPath } from '@canopy/protocol/share-deep-link';
import {
  SHARED_WORKSPACE_TEMPLATE_READER_VERSION,
  SHARED_WORKSPACE_TEMPLATE_READER_VERSION_HEADER,
} from '@canopy/protocol/workspace-templates';
import type {
  CanopyJsonValue,
  CatalogPluginsCache,
  CoreCoworkTemplateShareRecordParams,
  CoreCoworkTemplateShareRecordResult,
  CoreTemplateShareDesktopCreateParams,
  CoreTemplateShareDesktopCreateResult,
  CoreTemplateShareDesktopRepublishParams,
  CoreTemplateShareDesktopRepublishResult,
  CoreTemplateSharePluginRef,
  CoreTemplateShareSnapshotGetParams,
  CoreTemplateShareSnapshotGetResult,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import { validateId } from '../identifiers';
import { isJsonObject } from '../w5/file-store';
import type { StoredWorkspaceIndexRepository } from '../w5/workspace-index-repository';
import type { WorkspaceManifestRepository } from '../w5/workspace-manifest-repository';
import { WORKSPACE_MANIFEST_KEYS } from '../w5/workspace-metadata/manifest-keys';
import type {
  CloudAccountRequestPort,
  CloudAccountRequestRefusal,
  CloudAccountResponse,
} from '../cloud-account/request-port';
import type { DaemonCloudEndpoint } from '../cloud-account/daemon';

const CLOUD_REQUEST_TIMEOUT_MS = 15_000;
const GITHUB_HOSTS = new Set(['github.com', 'www.github.com']);
const GITHUB_OWNER = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const GITHUB_REPOSITORY = /^(?!\.{1,2}$)[A-Za-z0-9_.-]+$/;

function parseShareableGitHubSource(
  sourceUrl: string | null | undefined,
): string | undefined {
  const trimmed = (sourceUrl ?? '').trim();
  if (trimmed.length === 0) return undefined;
  let owner: string;
  let repo: string;
  if (trimmed.includes('://')) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      return undefined;
    }
    if (
      (url.protocol !== 'https:' && url.protocol !== 'http:') ||
      url.username !== '' ||
      url.password !== '' ||
      url.search !== '' ||
      url.hash !== '' ||
      !GITHUB_HOSTS.has(url.hostname.toLowerCase())
    ) {
      return undefined;
    }
    const segments = url.pathname.split('/').filter((part) => part !== '');
    if (segments.length !== 2) return undefined;
    owner = segments[0] ?? '';
    repo = (segments[1] ?? '').replace(/\.git$/i, '');
  } else {
    const segments = trimmed.split('/');
    if (segments.length !== 2) return undefined;
    owner = segments[0] ?? '';
    repo = (segments[1] ?? '').replace(/\.git$/i, '');
  }
  if (!GITHUB_OWNER.test(owner) || !GITHUB_REPOSITORY.test(repo)) {
    return undefined;
  }
  return `${owner}/${repo}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cloneJsonValue(value: unknown): CanopyJsonValue | undefined {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    const arr: CanopyJsonValue[] = [];
    for (const item of value) {
      const cloned = cloneJsonValue(item);
      if (cloned === undefined) return undefined;
      arr.push(cloned);
    }
    return arr;
  }
  if (isRecord(value)) {
    const obj: { [key: string]: CanopyJsonValue } = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      const cloned = cloneJsonValue(v);
      if (cloned === undefined) return undefined;
      obj[k] = cloned;
    }
    return obj;
  }
  return undefined;
}

function toJsonObject(value: unknown): Record<string, CanopyJsonValue> | null {
  if (!isRecord(value)) return null;
  const result: Record<string, CanopyJsonValue> = {};
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined) continue;
    const cloned = cloneJsonValue(v);
    if (cloned === undefined) return null;
    result[k] = cloned;
  }
  return result;
}

function isGitHubPluginRef(
  ref: PinnedShareablePluginRef,
): ref is Extract<
  PinnedShareablePluginRef,
  { type: 'plugin' | 'claude_plugin' }
> {
  return (
    (ref.type === 'plugin' || ref.type === 'claude_plugin') &&
    ref.marketplace.type === 'github'
  );
}

/**
 * CAN-10044 rules W3 and A3: resolve reviewed GitHub plugin commit pins from
 * the daemon's cached plugin marketplaces without trusting any renderer pin.
 */
export function resolveReviewedTemplatePluginPins(
  rawRefs: readonly CoreTemplateSharePluginRef[],
  marketplaces: CatalogPluginsCache['marketplaces'],
): CoreTemplateSharePluginRef[] {
  const parsedRefs: Array<
    | { readonly parsed: true; readonly ref: PinnedShareablePluginRef }
    | { readonly parsed: false; readonly raw: CoreTemplateSharePluginRef }
  > = rawRefs.map((raw) => {
    try {
      return { parsed: true, ref: normalizePinnedShareablePluginRef(raw) };
    } catch {
      if (raw.type === 'plugin' || raw.type === 'claude_plugin') {
        const stripped = { ...raw };
        delete stripped.revision;
        return { parsed: false, raw: stripped };
      }
      return { parsed: false, raw };
    }
  });

  const hasGitHub = parsedRefs.some(
    (entry) => entry.parsed && isGitHubPluginRef(entry.ref),
  );
  const revisions = new Map<string, string | undefined>();
  if (hasGitHub) {
    for (const marketplace of marketplaces) {
      for (const plugin of marketplace.plugins) {
        const ref = buildShareablePluginRef(plugin, marketplace, (sourceUrl) =>
          parseShareableGitHubSource(sourceUrl),
        );
        if (ref === undefined) continue;
        const pinned = withReviewedRevision(ref, plugin);
        const revision = 'revision' in pinned ? pinned.revision : undefined;
        for (const key of equivalentShareablePluginRefKeys(ref)) {
          revisions.set(
            key,
            revisions.has(key) && revisions.get(key) !== revision
              ? undefined
              : revision,
          );
        }
      }
    }
  }

  return parsedRefs.map((entry) => {
    if (!entry.parsed) return entry.raw;
    const { ref } = entry;
    if (ref.type !== 'plugin' && ref.type !== 'claude_plugin') {
      return ref;
    }
    const unpinned: Extract<
      PinnedShareablePluginRef,
      { type: 'plugin' | 'claude_plugin' }
    > = { ...ref };
    delete unpinned.revision;
    if (!isGitHubPluginRef(unpinned)) {
      return unpinned;
    }
    const revision = revisions.get(getShareablePluginRefKey(unpinned));
    return revision === undefined ? unpinned : { ...unpinned, revision };
  });
}

function extractServerError(body: unknown): {
  readonly message?: string;
  readonly serverCode?: string;
  readonly serverReason?: string;
  readonly isValidatedServerError: boolean;
} {
  if (!isRecord(body)) return { isValidatedServerError: false };
  const nested = isRecord(body.error) ? body.error : null;
  const message =
    typeof nested?.message === 'string'
      ? nested.message
      : typeof body.message === 'string'
        ? body.message
        : typeof body.error === 'string'
          ? body.error
          : undefined;
  const serverCode =
    typeof nested?.code === 'string'
      ? nested.code
      : typeof body.code === 'string'
        ? body.code
        : undefined;
  const serverReason =
    typeof nested?.reason === 'string'
      ? nested.reason
      : typeof body.reason === 'string'
        ? body.reason
        : undefined;
  const isValidatedServerError =
    message !== undefined || serverCode !== undefined;
  return {
    ...(message !== undefined && { message }),
    ...(serverCode !== undefined && { serverCode }),
    ...(serverReason !== undefined && { serverReason }),
    isValidatedServerError,
  };
}

function legacyPackageVersionRequired(
  status: number,
  body: unknown,
): number | null {
  if (
    status !== 426 ||
    !isRecord(body) ||
    body.code !== 'pipeline_package_client_upgrade_required'
  ) {
    return null;
  }
  const required = body.requiredPackageVersion;
  return typeof required === 'number' &&
    Number.isInteger(required) &&
    required >= 1 &&
    required < PIPELINE_PACKAGE_CLIENT_VERSION
    ? required
    : null;
}

function cloudError(options: {
  readonly cloudErrorCode: string;
  readonly message: string;
  readonly httpStatus?: number;
  readonly serverCode?: string;
  readonly serverReason?: string;
  readonly requestId?: string;
  readonly retryAfterMs?: number;
  readonly isValidatedServerError?: boolean;
  readonly failedRead?: boolean;
}): CanopyOperationError {
  const details: Record<string, CanopyJsonValue> = {
    cloudErrorCode: options.cloudErrorCode,
    ...(options.httpStatus !== undefined && { httpStatus: options.httpStatus }),
    ...(options.serverCode !== undefined && { serverCode: options.serverCode }),
    ...(options.serverReason !== undefined && {
      serverReason: options.serverReason,
    }),
    ...(options.requestId !== undefined && { requestId: options.requestId }),
    ...(options.retryAfterMs !== undefined && {
      retryAfterMs: options.retryAfterMs,
    }),
    ...(options.isValidatedServerError !== undefined && {
      isValidatedServerError: options.isValidatedServerError,
    }),
    ...(options.failedRead !== undefined && { failedRead: options.failedRead }),
  };
  const kind =
    options.cloudErrorCode === 'missing-api-key' || options.httpStatus === 401
      ? 'unauthenticated'
      : options.httpStatus === 404
        ? 'not_found'
        : options.httpStatus === 403
          ? 'permission_denied'
          : options.httpStatus === 409
            ? 'conflict'
            : options.httpStatus === 429
              ? 'resource_exhausted'
              : options.cloudErrorCode === 'network-error' ||
                  (options.httpStatus !== undefined &&
                    options.httpStatus >= 500)
                ? 'unavailable'
                : 'failed_precondition';
  return new CanopyOperationError({
    kind,
    code:
      kind === 'unauthenticated'
        ? 'core.workspace.templateShare.unauthenticated'
        : 'core.workspace.templateShare.cloudError',
    message: options.message,
    retry: { kind: 'never' },
    details,
  });
}

function refusalToCloudError(
  refusal: CloudAccountRequestRefusal,
  failedRead: boolean,
): CanopyOperationError {
  if (
    refusal.reason === 'signed_out' ||
    refusal.reason === 'session_expired' ||
    refusal.reason === 'rejected'
  ) {
    const parsed =
      refusal.reason === 'rejected' ? extractServerError(refusal.body) : null;
    return cloudError({
      cloudErrorCode:
        refusal.reason === 'rejected' ? 'http-error' : 'missing-api-key',
      message:
        parsed?.message ??
        (refusal.reason === 'rejected'
          ? 'HTTP 401: Authentication failed'
          : 'Sign in to Canopy Cloud to continue.'),
      ...(refusal.reason === 'rejected' && {
        httpStatus: 401,
        ...(parsed?.serverCode !== undefined && {
          serverCode: parsed.serverCode,
        }),
        ...(parsed?.serverReason !== undefined && {
          serverReason: parsed.serverReason,
        }),
        ...(refusal.requestId !== undefined && {
          requestId: refusal.requestId,
        }),
        isValidatedServerError: parsed?.isValidatedServerError ?? true,
      }),
      failedRead,
    });
  }
  if (refusal.reason === 'no_cloud') {
    return cloudError({
      cloudErrorCode: 'cloud-not-configured',
      message: 'Cloud endpoint is not configured.',
      failedRead,
    });
  }
  return cloudError({
    cloudErrorCode: 'network-error',
    message: 'Unable to reach Canopy Cloud.',
    failedRead,
  });
}

function responseToCloudError(
  response: CloudAccountResponse,
  failedRead: boolean,
): CanopyOperationError {
  const parsed = extractServerError(response.body);
  return cloudError({
    cloudErrorCode: 'http-error',
    message:
      parsed.message !== undefined
        ? `HTTP ${response.status}: ${parsed.message}`
        : `HTTP ${response.status}`,
    httpStatus: response.status,
    ...(parsed.serverCode !== undefined && { serverCode: parsed.serverCode }),
    ...(parsed.serverReason !== undefined && {
      serverReason: parsed.serverReason,
    }),
    ...(response.requestId !== undefined && { requestId: response.requestId }),
    ...(response.retryAfterMs !== undefined && {
      retryAfterMs: response.retryAfterMs,
    }),
    isValidatedServerError: parsed.isValidatedServerError,
    failedRead,
  });
}

export interface CoworkTemplateShareCloudDeps {
  readonly cloud: DaemonCloudEndpoint | null;
  readonly requests?: CloudAccountRequestPort;
  readonly fetch?: typeof fetch;
}

export interface CoworkTemplateShareCloudService {
  getSnapshot(
    params: CoreTemplateShareSnapshotGetParams,
    expectedAccountId?: string,
  ): Promise<CoreTemplateShareSnapshotGetResult>;
  create(
    params: CoreTemplateShareDesktopCreateParams,
    expectedAccountId?: string,
  ): Promise<CoreTemplateShareDesktopCreateResult>;
  republish(
    params: CoreTemplateShareDesktopRepublishParams,
    expectedAccountId?: string,
  ): Promise<CoreTemplateShareDesktopRepublishResult>;
  revoke(externalId: string, expectedAccountId?: string): Promise<{ ok: true }>;
}

export function createCoworkTemplateShareCloudService(
  deps: CoworkTemplateShareCloudDeps,
): CoworkTemplateShareCloudService {
  const fetcher = deps.fetch ?? globalThis.fetch;

  const requireCloud = (failedRead: boolean): DaemonCloudEndpoint => {
    if (!deps.cloud) {
      throw cloudError({
        cloudErrorCode: 'cloud-not-configured',
        message: 'Cloud endpoint is not configured.',
        failedRead,
      });
    }
    return deps.cloud;
  };

  const requireRequests = (failedRead: boolean): CloudAccountRequestPort => {
    if (!deps.requests) {
      throw cloudError({
        cloudErrorCode: 'missing-api-key',
        message: 'Sign in to Canopy Cloud to continue.',
        failedRead,
      });
    }
    return deps.requests;
  };

  const fetchPublicJson = async (
    url: string,
    extraHeaders?: Record<string, string>,
  ): Promise<
    | { readonly ok: true; readonly body: unknown }
    | {
        readonly ok: false;
        readonly status: number;
        readonly body: unknown;
        readonly requestId?: string;
        readonly retryAfterMs?: number;
      }
  > => {
    const headers = new Headers({ Accept: 'application/json' });
    if (extraHeaders) {
      for (const [k, v] of Object.entries(extraHeaders)) {
        headers.set(k, v);
      }
    }
    let response: Response;
    try {
      response = await fetcher(url, {
        method: 'GET',
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(CLOUD_REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw cloudError({
        cloudErrorCode: 'network-error',
        message: 'Unable to reach Canopy Cloud.',
        failedRead: true,
      });
    }
    const requestId = response.headers.get('x-request-id') ?? undefined;
    const retryAfterRaw = response.headers.get('retry-after');
    const retryAfterSec = retryAfterRaw !== null ? Number(retryAfterRaw) : NaN;
    const retryAfterMs =
      Number.isFinite(retryAfterSec) && retryAfterSec >= 0
        ? Math.round(retryAfterSec * 1000)
        : undefined;
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        body,
        ...(requestId !== undefined && { requestId }),
        ...(retryAfterMs !== undefined && { retryAfterMs }),
      };
    }
    return { ok: true, body };
  };

  return {
    async getSnapshot(
      params: CoreTemplateShareSnapshotGetParams,
      expectedAccountId?: string,
    ): Promise<CoreTemplateShareSnapshotGetResult> {
      const cloud = requireCloud(true);
      const publicPath = publicShareSnapshotApiPath(
        cloud.apiNamespace,
        'workspace',
        params.externalId,
      );
      const query = new URLSearchParams();
      if (params.expectedContentHash !== undefined) {
        query.set(
          'expectedWorkspaceTemplateContentHash',
          params.expectedContentHash,
        );
      }
      const querySuffix = query.size > 0 ? `?${query.toString()}` : '';
      const readerHeaders: Record<string, string> =
        params.readPluginPins === true
          ? {
              [SHARED_WORKSPACE_TEMPLATE_READER_VERSION_HEADER]: String(
                SHARED_WORKSPACE_TEMPLATE_READER_VERSION,
              ),
            }
          : {};

      const publicUrl = `${cloud.baseUrl}${publicPath}${querySuffix}`;
      let publicResult = await fetchPublicJson(publicUrl, {
        ...readerHeaders,
        [PIPELINE_PACKAGE_VERSION_HEADER]: String(
          PIPELINE_PACKAGE_CLIENT_VERSION,
        ),
      });
      if (!publicResult.ok) {
        const required = legacyPackageVersionRequired(
          publicResult.status,
          publicResult.body,
        );
        if (required !== null) {
          publicResult = await fetchPublicJson(publicUrl, {
            ...readerHeaders,
            [PIPELINE_PACKAGE_VERSION_HEADER]: String(required),
          });
        }
      }

      if (publicResult.ok) {
        const snapshot = toJsonObject(publicResult.body);
        if (!snapshot) {
          throw cloudError({
            cloudErrorCode: 'network-error',
            message: 'Invalid template share snapshot payload.',
            failedRead: true,
          });
        }
        return { snapshot };
      }

      if (publicResult.status !== 404) {
        const parsed = extractServerError(publicResult.body);
        throw cloudError({
          cloudErrorCode: 'http-error',
          message:
            parsed.message !== undefined
              ? `HTTP ${publicResult.status}: ${parsed.message}`
              : `HTTP ${publicResult.status}`,
          httpStatus: publicResult.status,
          ...(parsed.serverCode !== undefined && {
            serverCode: parsed.serverCode,
          }),
          ...(parsed.serverReason !== undefined && {
            serverReason: parsed.serverReason,
          }),
          ...(publicResult.requestId !== undefined && {
            requestId: publicResult.requestId,
          }),
          ...(publicResult.retryAfterMs !== undefined && {
            retryAfterMs: publicResult.retryAfterMs,
          }),
          isValidatedServerError: parsed.isValidatedServerError,
          failedRead: true,
        });
      }

      // 404 on anonymous public share: try authenticated TEAM/ORG share read.
      const requests = requireRequests(true);
      const scopedPath = `/api/v1/${cloud.apiNamespace}/workspace-template-shares/${encodeURIComponent(params.externalId)}${querySuffix}`;
      const sendScoped = async (
        packageVersion: number,
      ): Promise<CloudAccountResponse> => {
        const headers: Record<string, string> = {
          [PIPELINE_PACKAGE_VERSION_HEADER.toLowerCase()]:
            String(packageVersion),
          ...(params.readPluginPins === true && {
            [SHARED_WORKSPACE_TEMPLATE_READER_VERSION_HEADER.toLowerCase()]:
              String(SHARED_WORKSPACE_TEMPLATE_READER_VERSION),
          }),
        };
        const result = await requests.request({
          audience: {
            operation: 'core.workspace.templateShare.snapshot.get',
            key: randomUUID(),
          },
          method: 'GET',
          path: scopedPath,
          headers,
          requireValidated401: true,
          ...(expectedAccountId !== undefined && { expectedAccountId }),
        });
        if (result.kind === 'refused') {
          throw refusalToCloudError(result, true);
        }
        return result;
      };

      let authed = await sendScoped(PIPELINE_PACKAGE_CLIENT_VERSION);
      const requiredAuthed = legacyPackageVersionRequired(
        authed.status,
        authed.body,
      );
      if (requiredAuthed !== null) {
        authed = await sendScoped(requiredAuthed);
      }
      if (authed.status < 200 || authed.status > 299) {
        throw responseToCloudError(authed, true);
      }
      const snapshot = toJsonObject(authed.body);
      if (!snapshot) {
        throw cloudError({
          cloudErrorCode: 'network-error',
          message: 'Invalid template share snapshot payload.',
          failedRead: true,
        });
      }
      return { snapshot };
    },

    async create(
      params: CoreTemplateShareDesktopCreateParams,
      expectedAccountId?: string,
    ): Promise<CoreTemplateShareDesktopCreateResult> {
      const cloud = requireCloud(false);
      const requests = requireRequests(false);
      const body: Record<string, unknown> = {
        document: params.document,
        clientPublicationKey: params.clientPublicationKey,
        ...(params.audience !== undefined && { audience: params.audience }),
        ...(params.teamId !== undefined && { teamId: params.teamId }),
        ...(params.organizationId !== undefined && {
          organizationId: params.organizationId,
        }),
        ...(params.capabilityPackage !== undefined && {
          capabilityPackage: params.capabilityPackage,
        }),
        ...(params.committedPackageUploadId !== undefined && {
          committedPackageUploadId: params.committedPackageUploadId,
        }),
      };
      const result = await requests.request({
        audience: {
          operation: 'core.workspace.templateShare.desktop.create',
          key: params.clientPublicationKey,
        },
        method: 'POST',
        path: `/api/v1/${cloud.apiNamespace}/workspace-template-shares`,
        body,
        requireValidated401: true,
        ...(expectedAccountId !== undefined && { expectedAccountId }),
      });
      if (result.kind === 'refused') {
        throw refusalToCloudError(result, false);
      }
      if (result.status < 200 || result.status > 299) {
        throw responseToCloudError(result, false);
      }
      const payload = isRecord(result.body) ? result.body : null;
      if (
        !payload ||
        typeof payload.externalId !== 'string' ||
        typeof payload.sharePath !== 'string' ||
        typeof payload.pinnedContentHash !== 'string'
      ) {
        throw cloudError({
          cloudErrorCode: 'network-error',
          message: 'Invalid template share publish response.',
          failedRead: false,
        });
      }
      return {
        externalId: payload.externalId,
        sharePath: payload.sharePath,
        pinnedContentHash: payload.pinnedContentHash,
      };
    },

    async republish(
      params: CoreTemplateShareDesktopRepublishParams,
      expectedAccountId?: string,
    ): Promise<CoreTemplateShareDesktopRepublishResult> {
      const cloud = requireCloud(false);
      const requests = requireRequests(false);
      const body: Record<string, unknown> = {
        document: params.document,
        ...(params.audience !== undefined && { audience: params.audience }),
        ...(params.teamId !== undefined && { teamId: params.teamId }),
        ...(params.organizationId !== undefined && {
          organizationId: params.organizationId,
        }),
        ...(params.capabilityPackage !== undefined && {
          capabilityPackage: params.capabilityPackage,
        }),
        ...(params.committedPackageUploadId !== undefined && {
          committedPackageUploadId: params.committedPackageUploadId,
        }),
      };
      const result = await requests.request({
        audience: {
          operation: 'core.workspace.templateShare.desktop.republish',
          key: randomUUID(),
        },
        method: 'PUT',
        path: `/api/v1/${cloud.apiNamespace}/workspace-template-shares/${encodeURIComponent(params.externalId)}`,
        body,
        requireValidated401: true,
        ...(expectedAccountId !== undefined && { expectedAccountId }),
      });
      if (result.kind === 'refused') {
        throw refusalToCloudError(result, false);
      }
      if (result.status < 200 || result.status > 299) {
        throw responseToCloudError(result, false);
      }
      const payload = isRecord(result.body) ? result.body : null;
      if (!payload || typeof payload.pinnedContentHash !== 'string') {
        throw cloudError({
          cloudErrorCode: 'network-error',
          message: 'Invalid template share republish response.',
          failedRead: false,
        });
      }
      return { pinnedContentHash: payload.pinnedContentHash };
    },

    async revoke(
      externalId: string,
      expectedAccountId?: string,
    ): Promise<{ ok: true }> {
      const cloud = requireCloud(false);
      const requests = requireRequests(false);
      const result = await requests.request({
        audience: {
          operation: 'core.workspace.templateShare.desktop.revoke',
          key: randomUUID(),
        },
        method: 'DELETE',
        path: `/api/v1/${cloud.apiNamespace}/workspace-template-shares/${encodeURIComponent(externalId)}`,
        requireValidated401: true,
        ...(expectedAccountId !== undefined && { expectedAccountId }),
      });
      if (result.kind === 'refused') {
        throw refusalToCloudError(result, false);
      }
      if (result.status < 200 || result.status > 299) {
        throw responseToCloudError(result, false);
      }
      return { ok: true };
    },
  };
}

function orderManifestKeys(
  raw: Record<string, unknown>,
): Record<string, unknown> {
  const ordered: Record<string, unknown> = {};
  for (const key of WORKSPACE_MANIFEST_KEYS) {
    if (
      Object.prototype.hasOwnProperty.call(raw, key) &&
      raw[key] !== undefined
    ) {
      ordered[key] = raw[key];
    }
  }
  for (const [key, value] of Object.entries(raw)) {
    if (
      !Object.prototype.hasOwnProperty.call(ordered, key) &&
      value !== undefined
    ) {
      ordered[key] = value;
    }
  }
  return ordered;
}

/**
 * Single-writer W5 manifest update for `sharedTemplate*` fields on a Cowork
 * workspace, preserving every unknown manifest/cowork key.
 */
export async function recordCoworkTemplateShareInW5(
  deps: {
    readonly index: Pick<StoredWorkspaceIndexRepository, 'update'>;
    readonly manifests: Pick<
      WorkspaceManifestRepository,
      'serialize' | 'read' | 'replaceDocument'
    >;
  },
  params: CoreCoworkTemplateShareRecordParams,
): Promise<CoreCoworkTemplateShareRecordResult> {
  validateId(params.workspaceId, 'workspaceId');
  await deps.index.update(async (snapshot) => {
    if (snapshot.authority !== 'ok' && snapshot.authority !== 'absent') {
      throw new CanopyOperationError({
        kind: 'unavailable',
        code: 'core.workspace.cowork.unavailable',
        message: 'The workspace index is unavailable',
        retry: { kind: 'same_request' },
      });
    }
    const entry = snapshot.entries.find(
      (candidate) =>
        candidate.id === params.workspaceId && candidate.type === 'cowork',
    );
    if (!entry) {
      throw new CanopyOperationError({
        kind: 'not_found',
        code: 'core.workspace.cowork.notFound',
        message: 'Chat project not found',
        retry: { kind: 'never' },
      });
    }
    await deps.manifests.serialize(params.workspaceId, async () => {
      const read = await deps.manifests.read(params.workspaceId);
      if (read.authority === 'unreadable') {
        throw new CanopyOperationError({
          kind: 'unavailable',
          code: 'core.workspace.cowork.unavailable',
          message: 'The workspace configuration is unavailable',
          retry: { kind: 'same_request' },
        });
      }
      if (read.authority === 'absent' || !isJsonObject(read.document)) {
        throw new CanopyOperationError({
          kind: 'not_found',
          code: 'core.workspace.cowork.notFound',
          message: 'Chat project not found',
          retry: { kind: 'never' },
        });
      }
      if (read.document.type !== 'cowork') {
        throw new CanopyOperationError({
          kind: 'not_found',
          code: 'core.workspace.cowork.notFound',
          message: 'Chat project not found',
          retry: { kind: 'never' },
        });
      }
      const next: Record<string, unknown> = { ...read.document };
      if (params.change.kind === 'publication') {
        next.sharedTemplatePublicationKey = params.change.publicationKey;
      } else {
        if (params.change.metadata === null) {
          delete next.sharedTemplatePublicationKey;
          delete next.sharedTemplateExternalId;
          delete next.sharedTemplateContentHash;
        } else {
          next.sharedTemplateExternalId = params.change.metadata.externalId;
          next.sharedTemplateContentHash =
            params.change.metadata.pinnedContentHash;
        }
      }
      await deps.manifests.replaceDocument(
        params.workspaceId,
        orderManifestKeys(next),
        read,
      );
    });
    return { result: undefined };
  });
  return { workspaceId: params.workspaceId };
}
