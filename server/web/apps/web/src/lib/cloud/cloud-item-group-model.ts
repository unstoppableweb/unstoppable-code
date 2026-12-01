import {
  SIDEBAR_ITEM_GROUP_LIMIT,
  isSidebarItemGroupRetained,
  nextSidebarItemGroupColor,
  normalizeSidebarItemGroups,
  parseSidebarItemGroupsFile,
  readProjectedSidebarItemGroups,
  resolveSidebarItemGroupCollapsed,
  resolveSidebarItemGroupLabel,
  type SidebarItemGroup,
} from '@canopy/protocol/sidebar';
import { CloudLifecycleConflictError } from './cloud-errors';
import type { CloudItemGroupOperation } from './cloud-item-group-contract';

export class CloudItemGroupConflictError extends CloudLifecycleConflictError {
  constructor(
    readonly code:
      | 'item_groups_unavailable'
      | 'group_missing'
      | 'item_unavailable'
      | 'group_limit'
      | 'name_required',
  ) {
    super('The sidebar group could not be updated. Reload and try again.');
  }
}

/** Never interprets future or malformed metadata as an empty writable file. */
export function readCloudItemGroups(
  value: unknown,
  liveItemIds?: readonly string[],
): SidebarItemGroup[] {
  const record =
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? value
      : null;
  const rawGroups: unknown =
    record !== null && 'groups' in record ? record.groups : undefined;
  const inventory =
    liveItemIds ??
    readProjectedSidebarItemGroups(rawGroups).flatMap(
      (group) => group.memberIds,
    );
  const parsed = parseSidebarItemGroupsFile(value, { liveItemIds: inventory });
  if (parsed.status === 'missing') return [];
  if (parsed.status !== 'ok')
    throw new CloudItemGroupConflictError('item_groups_unavailable');
  return parsed.value.groups;
}

/** Unsupported metadata disables group edits without making the project unavailable. */
export function projectCloudItemGroupMetadata(
  value: unknown,
  liveItemIds: readonly string[],
): { itemGroups: SidebarItemGroup[]; itemGroupingAvailable: boolean } {
  try {
    return {
      itemGroups: readCloudItemGroups(value, liveItemIds),
      itemGroupingAvailable: true,
    };
  } catch (error) {
    if (error instanceof CloudItemGroupConflictError)
      return { itemGroups: [], itemGroupingAvailable: false };
    throw error;
  }
}

/** Replay one intent against authoritative roots; cloud task/group ordering is recency-owned. */
export function applyCloudItemGroupOperation(
  groups: readonly SidebarItemGroup[],
  liveItemIds: readonly string[],
  operation: CloudItemGroupOperation,
): SidebarItemGroup[] {
  const normalized = normalizeSidebarItemGroups(groups, { liveItemIds });
  if ('itemId' in operation && !liveItemIds.includes(operation.itemId))
    throw new CloudItemGroupConflictError('item_unavailable');
  if (operation.type === 'create') {
    // A transport retry keeps its original group id, including after another tab edits it.
    if (normalized.some((group) => group.id === operation.groupId))
      return normalized;
    if (normalized.length >= SIDEBAR_ITEM_GROUP_LIMIT)
      throw new CloudItemGroupConflictError('group_limit');
    const remaining = normalized
      .map((group) => {
        const memberIds = group.memberIds.filter(
          (id) => id !== operation.itemId,
        );
        return {
          ...group,
          memberIds,
          collapsed: resolveSidebarItemGroupCollapsed(
            { ...group, memberIds },
            group.memberIds.length,
          ),
        };
      })
      .filter(isSidebarItemGroupRetained);
    const color = operation.color ?? nextSidebarItemGroupColor(normalized);
    const label = resolveSidebarItemGroupLabel({
      name: operation.name,
      labelHidden: operation.labelHidden,
      others: remaining,
    });
    return [
      ...remaining,
      {
        id: operation.groupId,
        name: label.name,
        color,
        collapsed: false,
        ...(label.labelHidden ? { labelHidden: true } : {}),
        memberIds: [operation.itemId],
      },
    ];
  }
  if (
    operation.groupId !== null &&
    !normalized.some((group) => group.id === operation.groupId)
  )
    throw new CloudItemGroupConflictError('group_missing');
  if (operation.type === 'ungroup')
    return normalized.filter((group) => group.id !== operation.groupId);
  if (operation.type === 'update')
    return normalized
      .map((group) => {
        if (group.id !== operation.groupId) return group;
        const color = operation.color ?? group.color;
        const shouldResolveLabel =
          operation.name !== undefined ||
          operation.color !== undefined ||
          operation.labelHidden !== undefined;
        const label = shouldResolveLabel
          ? resolveSidebarItemGroupLabel({
              name: operation.name,
              labelHidden: operation.labelHidden,
              previous: group,
              others: normalized.filter((other) => other.id !== group.id),
            })
          : undefined;
        const updated = { ...group };
        if (operation.keepWhenEmpty === true) updated.keepWhenEmpty = true;
        else if (operation.keepWhenEmpty === false)
          delete updated.keepWhenEmpty;
        if (label !== undefined) {
          delete updated.labelHidden;
          updated.name = label.name;
          if (label.labelHidden) updated.labelHidden = true;
        }
        return {
          ...updated,
          ...(operation.color === undefined ? {} : { color }),
          ...(operation.collapsed === undefined
            ? {}
            : { collapsed: operation.collapsed }),
        };
      })
      .filter(isSidebarItemGroupRetained);
  return normalized
    .map((group) => {
      const memberIds =
        group.id === operation.groupId
          ? [
              ...group.memberIds.filter((id) => id !== operation.itemId),
              operation.itemId,
            ]
          : group.memberIds.filter((id) => id !== operation.itemId);
      return {
        ...group,
        memberIds,
        collapsed: resolveSidebarItemGroupCollapsed(
          { ...group, memberIds },
          group.memberIds.length,
        ),
      };
    })
    .filter(isSidebarItemGroupRetained);
}
