import { type SidebarItemGroupScope } from '@canopy/protocol/sidebar';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import {
  cloudItemGroupStateSchema,
  type CloudItemGroupState,
  type CloudItemGroupOperation,
} from '@/lib/cloud/cloud-item-group-contract';
import { cloudExternalIdOf } from './cloud-snapshot';
import { isUuid } from '@/lib/uuid';

export async function mutateCloudItemGroups(
  scope: SidebarItemGroupScope,
  operation: CloudItemGroupOperation,
  isCurrent: () => boolean,
  onChanged?: (workspaceLocalId: string, state: CloudItemGroupState) => void,
): Promise<CloudItemGroupState> {
  if (scope.appAdvisor || !scope.workspaceLocalId.startsWith('cloud:ws:'))
    throw new Error('This project does not support cloud grouping.');
  const externalId = cloudExternalIdOf(scope.workspaceLocalId);
  if (!isUuid(externalId)) throw new Error('Invalid project identifier.');
  const url = `/v1/cloud/workspaces/${encodeURIComponent(externalId)}/item-groups`;
  const initial = await fetchBackendUrl(url);
  if (!initial.ok) throw new Error('The sidebar groups could not be loaded.');
  let state = cloudItemGroupStateSchema.parse(await initial.json());
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (!isCurrent()) throw new Error('The selected account changed.');
    const response = await fetchBackendUrl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedRevision: state.revision, operation }),
    });
    const raw: unknown = await response.json();
    const parsed = cloudItemGroupStateSchema.safeParse(raw);
    if (response.ok && parsed.success) {
      if (!isCurrent()) throw new Error('The selected account changed.');
      onChanged?.(scope.workspaceLocalId, parsed.data);
      return parsed.data;
    }
    const changed =
      typeof raw === 'object' &&
      raw !== null &&
      'code' in raw &&
      raw.code === 'item_groups_changed';
    // Creation never rebases into an absent group: it may have committed and
    // then been deleted after a lost response. A new user action mints a new id.
    if (
      response.status !== 409 ||
      !changed ||
      !parsed.success ||
      operation.type === 'create'
    )
      throw new Error('The sidebar group changed. Reload and try again.');
    state = parsed.data;
  }
  throw new Error('The sidebar groups kept changing. Try again.');
}

// A module instance belongs to one browser tab; it excludes its own ACK from
// invalidation so a committed local patch does not retire an in-flight create.
const publisherId = crypto.randomUUID();
/** Identifier-only invalidation; each authenticated tab reloads its own authoritative projection. */
export function subscribeCloudItemGroupChanges(
  listener: () => void,
): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => {};
  const channel = new BroadcastChannel('cloud-sidebar-item-groups');
  channel.onmessage = (event: MessageEvent<unknown>): void => {
    const data = event.data;
    if (
      typeof data === 'object' &&
      data !== null &&
      'workspaceId' in data &&
      typeof data.workspaceId === 'string' &&
      isUuid(data.workspaceId) &&
      'publisherId' in data &&
      typeof data.publisherId === 'string' &&
      isUuid(data.publisherId) &&
      data.publisherId !== publisherId
    )
      listener();
  };
  return () => channel.close();
}
export function publishCloudItemGroupChange(workspaceLocalId: string): void {
  if (typeof BroadcastChannel === 'undefined') return;
  const channel = new BroadcastChannel('cloud-sidebar-item-groups');
  channel.postMessage({
    workspaceId: cloudExternalIdOf(workspaceLocalId),
    publisherId,
  });
  channel.close();
}
