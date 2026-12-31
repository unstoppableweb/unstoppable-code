import { assertInstalledResourceShare } from '../lib/resource-install-context';
import {
  assertResourceShareDestination,
  assertResourceShareTransition,
} from '../lib/resource-share-context';
import { assertShareScopeTarget } from '../lib/share-scope-target';
import {
  ShareOperationError,
  SkillSecretDetectedError,
} from '../sharing/share-operation-result';
import type {
  SharedCollectionPublicShareInfo,
  SharedCollectionSummary,
} from '@canopy/protocol/collections';
import type { PinnedShareablePluginRef } from '@canopy/protocol/plugins';
import {
  collectionSkillSecretMessage,
  scanSharedSkillForSecrets,
} from '@canopy/protocol/skills';
import {
  resourceContextEnabled,
  resourceAccountSnapshot,
  assertResourceAccountSnapshot,
  resourceContextSnapshot,
  assertResourceContextSnapshot,
  assertResourceContext,
  assertResourceContextForContext,
} from '../lib/resource-context';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { createResourceLaneInventory } from '../lib/resource-inventory';
import type {
  CreateSharedCollectionRequest,
  DeleteSharedCollectionRequest,
  ListSharedCollectionsRequest,
  ListSharedCollectionsResponse,
  SharedCollectionDetail,
  UpdateSharedCollectionRequest,
} from '@canopy/desktop-shared/types/collections';
import { BRAND } from '@canopy/brand/current';
import {
  requestCanopyCloudBinary,
  requestCanopyCloudJson,
  requestCanopyCloudJsonConditional,
  requestCanopyCloudNoContent,
  requestCanopyCloudPublicBinary,
  requestCanopyCloudPublicJson,
} from '../canopy-cloud/client';
import {
  withPackageVersionNegotiation,
  type PipelinePackageDownload,
} from '../pipelines/canopy-server-client';

const API_PREFIX = `/api/v1/${BRAND.web.apiNamespace}`;
const PACKAGE_API_PREFIX = '/api/v1';
/** One shared Collection's own API path. */
const sharePath = (collectionId: string): string =>
  `${API_PREFIX}/collections/${encodeURIComponent(collectionId)}`;

const listLanes = createResourceLaneInventory<SharedCollectionSummary>();
/**
 * A fail-closed read's own lanes: it never shares an in-flight page with a
 * read that may fall back in process (CAN-9913 7.11be).
 */
const failClosedListLanes =
  createResourceLaneInventory<SharedCollectionSummary>();

/** One list page's query: the request's, plus a resource lane's audience. */
export interface SharedCollectionPageQuery {
  limit?: number;
  cursor?: string;
  query?: string;
  createdBy?: 'me' | 'anyone';
  shareScope?: 'private' | 'organization';
  organizationId?: string;
}

/**
 * Reads one page. A lane read passes its cached ETag (`null` for none) and
 * may answer `not-modified`; the read without lanes passes `undefined`.
 */
export type SharedCollectionPageFetch = (
  query: SharedCollectionPageQuery,
  etag: string | null | undefined,
) => Promise<
  | { status: 'not-modified' }
  | {
      status: 'fresh';
      body: ListSharedCollectionsResponse;
      etag: string | null;
    }
>;

/** The page read with main's own cloud client. */
export const fetchSharedCollectionPage: SharedCollectionPageFetch = async (
  page,
  etag,
) => {
  const query = new URLSearchParams();
  if (page.limit !== undefined) query.set('limit', String(page.limit));
  if (page.cursor) query.set('cursor', page.cursor);
  if (page.query) query.set('q', page.query);
  if (page.createdBy) query.set('createdBy', page.createdBy);
  if (page.shareScope) query.set('shareScope', page.shareScope);
  if (page.organizationId) query.set('organizationId', page.organizationId);
  const suffix = query.size > 0 ? `?${query.toString()}` : '';
  const path = `${API_PREFIX}/collections${suffix}`;
  if (etag === undefined)
    return {
      status: 'fresh',
      body: await requestCanopyCloudJson<ListSharedCollectionsResponse>(path),
      etag: null,
    };
  return requestCanopyCloudJsonConditional<ListSharedCollectionsResponse>(
    path,
    { etag },
  );
};

export async function listSharedCollections(
  request: ListSharedCollectionsRequest,
  fetchPage: SharedCollectionPageFetch = fetchSharedCollectionPage,
  failClosed?: boolean,
): Promise<ListSharedCollectionsResponse> {
  const base = {
    ...(request.limit !== undefined ? { limit: request.limit } : {}),
    ...(request.query ? { query: request.query } : {}),
    ...(request.createdBy ? { createdBy: request.createdBy } : {}),
  };
  if (resourceContextEnabled()) {
    const result = await (failClosed ? failClosedListLanes : listLanes)(
      request,
      async (lane, cursor, etag) => {
        const response = await fetchPage(
          {
            ...base,
            ...(cursor ? { cursor } : {}),
            ...(lane.kind === 'organization'
              ? {
                  shareScope: 'organization',
                  organizationId: lane.organizationId,
                }
              : { shareScope: 'private' }),
          },
          etag,
        );
        return response.status === 'not-modified'
          ? response
          : {
              ...response,
              body: {
                data: response.body.collections,
                nextCursor: response.body.nextCursor ?? null,
              },
            };
      },
    );
    return {
      collections: result.data,
      ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
    };
  }
  const page = await fetchPage(
    { ...base, ...(request.cursor ? { cursor: request.cursor } : {}) },
    undefined,
  );
  if (page.status === 'not-modified')
    throw new Error('Unexpected shared Collections answer.');
  return page.body;
}

/** Reads one share's detail; main's own client unless a caller passes another. */
export type SharedCollectionDetailRead = (
  collectionId: string,
  signal?: AbortSignal,
) => Promise<SharedCollectionDetail>;

export async function readSharedCollection(
  collectionId: string,
  signal?: AbortSignal,
): Promise<SharedCollectionDetail> {
  return withPackageVersionNegotiation((headers) =>
    requestCanopyCloudJson<SharedCollectionDetail>(sharePath(collectionId), {
      headers,
      ...(signal ? { signal } : {}),
    }),
  );
}

export async function getSharedCollection(
  collectionId: string,
  signal?: AbortSignal,
  read: SharedCollectionDetailRead = readSharedCollection,
): Promise<SharedCollectionDetail> {
  const snapshot = resourceContextEnabled()
    ? await resourceContextSnapshot()
    : undefined;
  const detail = await read(collectionId, signal);
  await assertResourceContext({ owner: detail.owner });
  if (snapshot !== undefined) await assertResourceContextSnapshot(snapshot);
  return detail;
}

export async function getSharedCollectionForContext(
  collectionId: string,
  context: WorkspaceContext,
  signal?: AbortSignal,
): Promise<SharedCollectionDetail> {
  const snapshot = await resourceAccountSnapshot();
  const detail = await readSharedCollection(collectionId, signal);
  await assertResourceContextForContext({ owner: detail.owner }, context);
  await assertResourceAccountSnapshot(snapshot);
  return detail;
}

/**
 * One private package request, checked against the resource context before
 * and after when it is on: the share is read first, and nothing is sent once
 * `signal` aborts.
 */
async function inResourceContext<T>(
  collectionId: string,
  signal: AbortSignal | undefined,
  send: () => Promise<T>,
): Promise<T> {
  const snapshot = resourceContextEnabled()
    ? await resourceContextSnapshot()
    : undefined;
  if (snapshot !== undefined) {
    await getSharedCollection(collectionId, signal);
    await assertResourceContextSnapshot(snapshot);
  }
  signal?.throwIfAborted();
  const result = await send();
  if (snapshot !== undefined) await assertResourceContextSnapshot(snapshot);
  return result;
}

export function getCollectionPackage(
  collectionId: string,
  expectedPackageDigest: string,
  /** Aborts each request, also before it is sent (CAN-4170 PR 4d). */
  signal?: AbortSignal,
): Promise<PipelinePackageDownload> {
  return inResourceContext(collectionId, signal, () => {
    const query = new URLSearchParams({ expectedPackageDigest });
    return withPackageVersionNegotiation((headers) =>
      requestCanopyCloudJson<PipelinePackageDownload>(
        `${PACKAGE_API_PREFIX}/collections/${encodeURIComponent(collectionId)}/package?${query.toString()}`,
        { headers, ...(signal ? { signal } : {}) },
      ),
    );
  });
}

export function getCollectionPackageBlob(
  collectionId: string,
  expectedPackageDigest: string,
  sha256: string,
  /** Aborts each request, also before it is sent (CAN-4170 PR 4d). */
  signal?: AbortSignal,
): Promise<Uint8Array> {
  return inResourceContext(collectionId, signal, async () => {
    const query = new URLSearchParams({ expectedPackageDigest });
    return new Uint8Array(
      await withPackageVersionNegotiation((headers) =>
        requestCanopyCloudBinary(
          `${PACKAGE_API_PREFIX}/collections/${encodeURIComponent(collectionId)}/package/blobs/${encodeURIComponent(sha256)}?${query.toString()}`,
          { headers, ...(signal ? { signal } : {}) },
        ),
      ),
    );
  });
}

export async function getPublicCollectionPackage(
  collectionId: string,
  expectedPackageDigest: string,
  /** Aborts each request, also before it is sent (CAN-4170 PR 4d). */
  signal?: AbortSignal,
): Promise<PipelinePackageDownload> {
  const query = new URLSearchParams({ expectedPackageDigest });
  return withPackageVersionNegotiation((headers) =>
    requestCanopyCloudPublicJson<PipelinePackageDownload>(
      `${PACKAGE_API_PREFIX}/public-shares/collections/${encodeURIComponent(collectionId)}/package?${query.toString()}`,
      { headers, ...(signal ? { signal } : {}) },
    ),
  );
}

export async function getPublicCollectionPackageBlob(
  collectionId: string,
  expectedPackageDigest: string,
  sha256: string,
  /** Aborts each request, also before it is sent (CAN-4170 PR 4d). */
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const query = new URLSearchParams({ expectedPackageDigest });
  return new Uint8Array(
    await withPackageVersionNegotiation((headers) =>
      requestCanopyCloudPublicBinary(
        `${PACKAGE_API_PREFIX}/public-shares/collections/${encodeURIComponent(collectionId)}/package/blobs/${encodeURIComponent(sha256)}?${query.toString()}`,
        { headers, ...(signal ? { signal } : {}) },
      ),
    ),
  );
}

async function assertCollectionCanBeShared(
  sourceCollectionId: string | undefined,
): Promise<void> {
  if (!sourceCollectionId) return;
  const { readCollectionConfig } = await import('./collection-store');
  const source = await readCollectionConfig(sourceCollectionId);
  if (!source) throw new Error('Collection not found.');
  if (source.collection.mcpServers.length > 0) {
    throw new ShareOperationError(
      'unavailable',
      'Collections containing MCP servers cannot be shared.',
      'access',
    );
  }
}

/**
 * Refuses to upload a collection whose custom skill text looks like it holds
 * a secret (CAN-7226). It runs on the exact text that would be sent, before
 * any read or request, so a refused share makes no network call. The message
 * names the skill, file and rule, never the match.
 */
function assertCustomSkillsHoldNoSecrets(
  customSkills: CreateSharedCollectionRequest['customSkills'],
): void {
  for (const skill of customSkills ?? []) {
    const finding = scanSharedSkillForSecrets({
      skillName: skill.name,
      files: [{ path: 'SKILL.md', text: skill.rawSkill }],
    });
    if (finding !== null)
      throw new SkillSecretDetectedError(
        collectionSkillSecretMessage(finding),
        'access',
      );
  }
}

/** A detail getter with main's resource fences over `read`. */
const fencedGet =
  (read: SharedCollectionDetailRead) =>
  (id: string): Promise<SharedCollectionDetail> =>
    getSharedCollection(id, undefined, read);

/**
 * Main's checks before a share is created, wherever it is sent: audience,
 * secrets in the exact skill text, MCP members, destination and installed
 * source. `read` reads share details for the installed-source check.
 */
export async function assertSharedCollectionCreate(
  request: CreateSharedCollectionRequest,
  read: SharedCollectionDetailRead = readSharedCollection,
): Promise<void> {
  assertShareScopeTarget(request, 'a collection');
  assertCustomSkillsHoldNoSecrets(request.customSkills);
  await assertCollectionCanBeShared(request.sourceCollectionId);
  if (resourceContextEnabled()) {
    const destination = await assertResourceShareDestination(request);
    if (request.sourceCollectionId) {
      await assertInstalledResourceShare(
        'collections',
        request.sourceCollectionId,
        destination,
        fencedGet(read),
      );
    }
  }
}

/** A share write's reviewed request: main's own pins (CAN-10044 rule C1). */
type ShareWriteRequest = CreateSharedCollectionRequest & {
  pluginPins?: readonly PinnedShareablePluginRef[];
};

/** The body fields a create and an update both send, each only when set. */
const shareBodyTail = (
  request: ShareWriteRequest,
): Partial<ShareWriteRequest> => ({
  ...(request.shareScope === 'team' && request.teamId
    ? { teamId: request.teamId }
    : {}),
  ...(request.shareScope === 'organization' && request.organizationId
    ? { organizationId: request.organizationId }
    : {}),
  ...(request.capabilityPackage !== undefined
    ? { capabilityPackage: request.capabilityPackage }
    : {}),
  ...(request.committedPackageUploadId !== undefined
    ? { committedPackageUploadId: request.committedPackageUploadId }
    : {}),
  ...(request.pluginPins !== undefined
    ? { pluginPins: request.pluginPins }
    : {}),
});

export async function createSharedCollection(
  request: CreateSharedCollectionRequest & {
    /** Main's reviewed pins (CAN-10044 rule C1), never a renderer field. */
    pluginPins?: readonly PinnedShareablePluginRef[];
  },
): Promise<SharedCollectionDetail> {
  await assertSharedCollectionCreate(request);
  return requestCanopyCloudJson<SharedCollectionDetail>(
    `${API_PREFIX}/collections`,
    {
      method: 'POST',
      body: JSON.stringify({
        rawCollection: request.rawCollection,
        ...(request.customSkills ? { customSkills: request.customSkills } : {}),
        ...(request.shareScope !== undefined
          ? { shareScope: request.shareScope }
          : {}),
        ...shareBodyTail(request),
      }),
    },
  );
}

/** Main's checks before a share is updated, wherever it is sent; see create. */
export async function assertSharedCollectionUpdate(
  request: UpdateSharedCollectionRequest,
  read: SharedCollectionDetailRead = readSharedCollection,
): Promise<void> {
  assertShareScopeTarget(request, 'a collection');
  assertCustomSkillsHoldNoSecrets(request.customSkills);
  await assertCollectionCanBeShared(request.sourceCollectionId);
  if (resourceContextEnabled()) {
    const current = await fencedGet(read)(request.collectionId);
    if (request.shareScope) {
      const destination = await assertResourceShareDestination(request);
      await assertResourceShareTransition(current.owner, destination);
      if (request.sourceCollectionId) {
        await assertInstalledResourceShare(
          'collections',
          request.sourceCollectionId,
          destination,
          fencedGet(read),
        );
      }
    }
  }
}

export async function updateSharedCollection(
  request: UpdateSharedCollectionRequest & {
    /** Main's reviewed pins (CAN-10044 rule C1), never a renderer field. */
    pluginPins?: readonly PinnedShareablePluginRef[];
  },
): Promise<SharedCollectionDetail> {
  await assertSharedCollectionUpdate(request);
  return requestCanopyCloudJson<SharedCollectionDetail>(
    sharePath(request.collectionId),
    {
      method: 'PUT',
      body: JSON.stringify({
        rawCollection: request.rawCollection,
        ...(request.customSkills ? { customSkills: request.customSkills } : {}),
        ...(request.expectedContentHash
          ? { expectedContentHash: request.expectedContentHash }
          : {}),
        ...(request.shareScope ? { shareScope: request.shareScope } : {}),
        ...shareBodyTail(request),
      }),
    },
  );
}

/**
 * A share's delete and public link changes are checked against the selected
 * resource context first: its owner must be in that context.
 */
export async function assertSharedCollectionAccess(
  collectionId: string,
  read: SharedCollectionDetailRead = readSharedCollection,
): Promise<void> {
  if (resourceContextEnabled()) await fencedGet(read)(collectionId);
}

export async function deleteSharedCollection(
  request: DeleteSharedCollectionRequest,
): Promise<void> {
  await assertSharedCollectionAccess(request.collectionId);
  await requestCanopyCloudNoContent(sharePath(request.collectionId), {
    method: 'DELETE',
  });
}

export async function publishCollectionPublicShare(
  collectionId: string,
): Promise<SharedCollectionPublicShareInfo> {
  await assertSharedCollectionAccess(collectionId);
  const response = await requestCanopyCloudJson<{
    publicShare: SharedCollectionPublicShareInfo;
  }>(`${sharePath(collectionId)}/public-share`, { method: 'POST' });
  return response.publicShare;
}

export async function revokeCollectionPublicShare(
  collectionId: string,
): Promise<void> {
  await assertSharedCollectionAccess(collectionId);
  await requestCanopyCloudNoContent(`${sharePath(collectionId)}/public-share`, {
    method: 'DELETE',
  });
}
