import { BRAND } from '@canopy/brand/current';
import {
  SHARED_PLUGIN_READER_VERSION,
  SHARED_PLUGIN_READER_VERSION_HEADER,
} from '@canopy/protocol';
import type { ResourceLane } from '@canopy/desktop-shared/lib/resource-lanes';
import {
  assertResourceContext,
  assertResourceContextSnapshot,
  resourceContextEnabled,
  resourceContextSnapshot,
} from '../lib/resource-context';
import { createResourceLaneInventory } from '../lib/resource-inventory';
import { assertCanopyCloudCapability } from '../canopy-cloud/client';
import type {
  ListSharedPluginsRequest,
  SharedPluginCreateRequest,
  SharedPluginDetail,
  SharedPluginPublicShareInfo,
  SharedPluginSummary,
  SharedPluginUpdateRequest,
} from '@canopy/execution-engine/types/plugins';
import {
  requestCanopyCloudJson as requestJson,
  requestCanopyCloudJsonConditional,
  requestCanopyCloudNoContent as requestNoContent,
} from '../canopy-cloud/client';

const API_PREFIX = `/api/v1/${BRAND.web.apiNamespace}`;

const PLUGINS_CAPABILITY = 'plugins-crud-v1';
type PluginLaneRow = {
  id: string;
  owner: SharedPluginSummary['owner'];
  plugin: SharedPluginSummary;
};
const listPluginLanes = createResourceLaneInventory<PluginLaneRow>();
/**
 * A fail-closed read's own lanes: it never shares an in-flight page with a
 * read that may fall back in process (CAN-9913 7.11aq).
 */
const failClosedPluginLanes = createResourceLaneInventory<PluginLaneRow>();

export type SharedPluginLaneConditionalResult =
  | { status: 'not-modified' }
  | { status: 'fresh'; data: SharedPluginSummary[]; etag: string | null };

/**
 * Capability negotiation for every shared-plugin Cloud call: a Cloud that does
 * not advertise `plugins-crud-v1` fails here with the negotiated error rather
 * than at an unsupported endpoint. Shared by the IPC handlers and the portal's
 * `share_plugin` service path.
 */
export async function assertSharedPluginsSupported(): Promise<void> {
  await assertCanopyCloudCapability(PLUGINS_CAPABILITY);
}

async function listSharedPluginLaneInProcess(
  lane: ResourceLane,
  request: Pick<ListSharedPluginsRequest, 'createdBy' | 'query'>,
  etag: string | null,
): Promise<SharedPluginLaneConditionalResult> {
  const query = new URLSearchParams({
    shareScope: lane.kind === 'personal' ? 'private' : 'organization',
  });
  if (request.createdBy) query.set('createdBy', request.createdBy);
  if (request.query) query.set('q', request.query);
  if (lane.kind === 'organization')
    query.set('organizationId', lane.organizationId);
  const result = await requestCanopyCloudJsonConditional<{
    data: SharedPluginSummary[];
  }>(`${API_PREFIX}/plugins?${query}`, { etag });
  if (result.status === 'not-modified') return result;
  return { status: 'fresh', data: result.body.data, etag: result.etag };
}

export async function listSharedPlugins(
  request: Pick<ListSharedPluginsRequest, 'createdBy' | 'query'> = {},
  fetchLane?: (
    lane: ResourceLane,
    etag: string | null,
    inProcess: () => Promise<SharedPluginLaneConditionalResult>,
  ) => Promise<SharedPluginLaneConditionalResult>,
  failClosed?: boolean,
): Promise<SharedPluginSummary[]> {
  if (resourceContextEnabled()) {
    const page = await (failClosed ? failClosedPluginLanes : listPluginLanes)(
      request,
      async (lane, _cursor, etag) => {
        const inProcess = (): Promise<SharedPluginLaneConditionalResult> =>
          listSharedPluginLaneInProcess(lane, request, etag);
        const result = fetchLane
          ? await fetchLane(lane, etag, inProcess)
          : await inProcess();
        if (result.status === 'not-modified') return result;
        return {
          status: 'fresh',
          etag: result.etag,
          body: {
            data: result.data.map((row) => ({
              id: row.externalId,
              owner: row.owner,
              plugin: row,
            })),
            nextCursor: null,
          },
        };
      },
    );
    return page.data.map((row) => row.plugin);
  }
  const query = new URLSearchParams();
  if (request.createdBy) query.set('createdBy', request.createdBy);
  if (request.query) query.set('q', request.query);
  const response = await requestJson<{ data: SharedPluginSummary[] }>(
    `${API_PREFIX}/plugins${query.size > 0 ? `?${query}` : ''}`,
  );
  return response.data;
}

/**
 * `readPluginPins` reads as plugin reader 2 (CAN-10142 rule S2): `ref` then
 * carries the commit the sharer reviewed as `revision`. Only a caller that
 * hands `ref` to the pin-honouring shared install may ask; every other read
 * stays reader 1, byte for byte.
 */
export async function getSharedPlugin(
  remoteId: string,
  { readPluginPins = false }: { readonly readPluginPins?: boolean } = {},
): Promise<SharedPluginDetail> {
  const snapshot = resourceContextEnabled()
    ? await resourceContextSnapshot()
    : undefined;
  const detail = await requestJson<SharedPluginDetail>(
    `${API_PREFIX}/plugins/${encodeURIComponent(remoteId)}`,
    readPluginPins
      ? {
          headers: {
            [SHARED_PLUGIN_READER_VERSION_HEADER]: String(
              SHARED_PLUGIN_READER_VERSION,
            ),
          },
        }
      : undefined,
  );
  if (snapshot !== undefined) {
    await assertResourceContext({ owner: detail.owner });
    await assertResourceContextSnapshot(snapshot);
  }
  return detail;
}

export async function createSharedPlugin(
  request: SharedPluginCreateRequest,
): Promise<SharedPluginDetail> {
  return requestJson<SharedPluginDetail>(`${API_PREFIX}/plugins`, {
    method: 'POST',
    body: JSON.stringify({
      ref: request.ref,
      name: request.name,
      ...(request.description !== undefined
        ? { description: request.description }
        : {}),
      ...(request.shareScope !== undefined
        ? { shareScope: request.shareScope }
        : {}),
      ...(request.teamId !== undefined ? { teamId: request.teamId } : {}),
      ...(request.organizationId !== undefined
        ? { organizationId: request.organizationId }
        : {}),
    }),
  });
}

export async function updateSharedPlugin(
  request: SharedPluginUpdateRequest,
): Promise<SharedPluginDetail> {
  if (resourceContextEnabled()) await getSharedPlugin(request.remoteId);
  return requestJson<SharedPluginDetail>(
    `${API_PREFIX}/plugins/${encodeURIComponent(request.remoteId)}`,
    {
      method: 'PUT',
      body: JSON.stringify({
        ref: request.ref,
        name: request.name,
        ...(request.description !== undefined
          ? { description: request.description }
          : {}),
        ...(request.shareScope !== undefined
          ? { shareScope: request.shareScope }
          : {}),
        ...(request.teamId !== undefined ? { teamId: request.teamId } : {}),
        ...(request.organizationId !== undefined
          ? { organizationId: request.organizationId }
          : {}),
      }),
    },
  );
}

export async function deleteSharedPlugin(remoteId: string): Promise<void> {
  if (resourceContextEnabled()) await getSharedPlugin(remoteId);
  await requestNoContent(
    `${API_PREFIX}/plugins/${encodeURIComponent(remoteId)}`,
    { method: 'DELETE' },
  );
}

export async function publishPluginPublicShare(
  remoteId: string,
): Promise<SharedPluginPublicShareInfo> {
  if (resourceContextEnabled()) await getSharedPlugin(remoteId);
  const response = await requestJson<{
    publicShare: SharedPluginPublicShareInfo;
  }>(`${API_PREFIX}/plugins/${encodeURIComponent(remoteId)}/public-share`, {
    method: 'POST',
  });
  return response.publicShare;
}

export async function revokePluginPublicShare(remoteId: string): Promise<void> {
  if (resourceContextEnabled()) await getSharedPlugin(remoteId);
  await requestNoContent(
    `${API_PREFIX}/plugins/${encodeURIComponent(remoteId)}/public-share`,
    { method: 'DELETE' },
  );
}
