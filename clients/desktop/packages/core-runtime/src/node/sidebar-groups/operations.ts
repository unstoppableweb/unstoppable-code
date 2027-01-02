import { randomUUID } from 'node:crypto';
import {
  findSidebarItemGroupByName,
  pickSidebarItemGroupColor,
  anchorKeptSidebarItemGroups,
  isSidebarItemGroupWithoutInFlowMembers,
  SIDEBAR_ITEM_GROUP_LIMIT,
  normalizeSidebarItemGroups,
  normalizeGroupedOrder,
  nextSidebarItemGroupColor,
  resolveSidebarItemGroupLabel,
  resolveSidebarItemGroupCollapsed,
  type SidebarItemGroup,
} from '@canopy/protocol/sidebar';
import {
  emptySlotIndex,
  sidebarGroupItemId,
  sidebarGroupPinnedIds,
  sidebarGroupRegistryItems,
  type SidebarGroupItemRow,
  type SidebarGroupWorktreeRow,
} from './registry-reconcile';
import {
  preserveSidebarItemGroupSavedReferences,
  readSidebarItemGroupsViews,
  sidebarGroupInventory,
  writeSidebarItemGroups,
  type SidebarGroupInventory,
  type SidebarItemGroupsWriteOptions,
} from './sidecar-store';

export type SidebarItemGroupRefusalCode =
  | 'group_limit_reached'
  | 'item_not_groupable'
  | 'group_not_found';

export class SidebarItemGroupRefusalError extends Error {
  constructor(
    readonly code: SidebarItemGroupRefusalCode,
    message: string,
  ) {
    super(message);
    this.name = 'SidebarItemGroupRefusalError';
  }
}

export function groupLimitReached(): SidebarItemGroupRefusalError {
  return new SidebarItemGroupRefusalError(
    'group_limit_reached',
    'Sidebar item group limit reached',
  );
}

function itemNotGroupable(): SidebarItemGroupRefusalError {
  return new SidebarItemGroupRefusalError(
    'item_not_groupable',
    'Sidebar item cannot be grouped',
  );
}

export const INVALID_SIDEBAR_GROUP_MOVE_ANCHOR =
  'Invalid sidebar group move anchor';

export interface SidebarGroupRegistryState<
  Item extends SidebarGroupItemRow = SidebarGroupItemRow,
> {
  items: readonly Item[];
  inventory: SidebarGroupInventory;
  savedGroups: SidebarItemGroup[];
  savedReferenceWorkspaceId?: string;
  units: string[][];
  groups: SidebarItemGroup[];
  order: string[];
  sortMode: 'manual' | 'last-updated';
  unstack?: (itemId: string) => string[][];
}

type State = SidebarGroupRegistryState;

export function requireGroup(state: State, targetId: string): SidebarItemGroup {
  const group = state.groups.find((candidate) => candidate.id === targetId);
  if (!group)
    throw new SidebarItemGroupRefusalError(
      'group_not_found',
      'Sidebar item group no longer exists',
    );
  return group;
}

export function requireItem(
  state: State,
  itemId: string,
  joinsGroup = false,
): string[] {
  if (
    joinsGroup &&
    state.unstack &&
    state.units.some((unit) => unit.indexOf(itemId) > 0)
  ) {
    state.units = state.unstack(itemId);
    state.inventory = sidebarGroupInventory(
      sidebarGroupRegistryItems(state.items),
      state.units.flatMap((unit) => unit.slice(1)),
      state.savedReferenceWorkspaceId,
    );
  }
  if (
    !state.inventory.liveItemIds.includes(itemId) ||
    state.inventory.ineligibleItemIds?.includes(itemId)
  )
    throw itemNotGroupable();
  const pinned = sidebarGroupPinnedIds(state.items);
  const unit = state.units.find((candidate) => candidate[0] === itemId);
  return unit
    ? pinned.has(itemId)
      ? [itemId]
      : unit.filter((id) => !pinned.has(id))
    : [itemId];
}

function orderWithEmptySlots(state: State): string[] {
  const pinned = sidebarGroupPinnedIds(state.items);
  const slots = new Map<number, string[]>();
  for (const group of state.groups) {
    if (!isSidebarItemGroupWithoutInFlowMembers(group, pinned)) continue;
    const index = emptySlotIndex(
      state.order,
      state.groups,
      state.units,
      group.emptyAnchorId,
      pinned,
    );
    slots.set(index, [...(slots.get(index) ?? []), group.id]);
  }
  if (slots.size === 0) return state.order;
  return state.order
    .flatMap((id, index) => [...(slots.get(index) ?? []), id])
    .concat(slots.get(state.order.length) ?? []);
}

function applySlotOrder(state: State, order: string[]): void {
  const pinned = sidebarGroupPinnedIds(state.items);
  const empty = state.groups.filter((group) =>
    isSidebarItemGroupWithoutInFlowMembers(group, pinned),
  );
  if (empty.length === 0) {
    state.order = order;
    return;
  }
  const live = new Set(state.inventory.liveItemIds);
  const nonFlow = new Set([
    ...(state.inventory.ineligibleItemIds ?? []),
    ...pinned,
  ]);
  for (const group of empty) {
    const index = order.indexOf(group.id);
    if (index < 0) continue;
    const anchor = order
      .slice(index + 1)
      .find((id) => live.has(id) && !nonFlow.has(id));
    delete group.emptyAnchorId;
    if (anchor !== undefined) group.emptyAnchorId = anchor;
  }
  empty.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  let emptyIndex = 0;
  state.groups = state.groups.map((group) =>
    isSidebarItemGroupWithoutInFlowMembers(group, pinned)
      ? (empty[emptyIndex++] ?? group)
      : group,
  );
  state.order = order.filter((id) => live.has(id));
}

export function moveBlock(
  state: State,
  moving: string[],
  before?: string,
  after?: string,
): void {
  if (!before && !after) return;
  const pinned = sidebarGroupPinnedIds(state.items);
  const anchor = before ?? after;
  const group = state.groups.find((candidate) => candidate.id === anchor);
  const anchorIds = group
    ? state.units
        .filter(
          (unit) =>
            !pinned.has(unit[0] ?? '') &&
            group.memberIds.includes(unit[0] ?? ''),
        )
        .flatMap((unit) => unit.filter((id) => !pinned.has(id)))
    : anchor !== undefined && pinned.has(anchor)
      ? [anchor]
      : state.units
          .find((unit) => unit[0] === anchor)
          ?.filter((id) => !pinned.has(id));
  const targetIds =
    group &&
    anchorIds?.length === 0 &&
    isSidebarItemGroupWithoutInFlowMembers(group, pinned)
      ? [group.id]
      : anchorIds;
  if (!targetIds?.length || targetIds.some((item) => moving.includes(item)))
    throw new Error(INVALID_SIDEBAR_GROUP_MOVE_ANCHOR);
  if (state.sortMode !== 'manual') return;
  const rest = orderWithEmptySlots(state).filter(
    (item) => !moving.includes(item),
  );
  const positions = targetIds.map((item) => rest.indexOf(item));
  if (positions.some((position) => position < 0))
    throw new Error(INVALID_SIDEBAR_GROUP_MOVE_ANCHOR);
  const slot = before ? Math.min(...positions) : Math.max(...positions) + 1;
  rest.splice(slot, 0, ...moving);
  applySlotOrder(state, rest);
}

function moveEmptyGroup(
  state: State,
  group: SidebarItemGroup,
  before?: string,
  after?: string,
): void {
  moveBlock(state, [group.id], before, after);
}

type Color = SidebarItemGroup['color'];

export const SIDEBAR_GROUP_DECISIONS = {
  assign(
    state: State,
    request: { itemId: string; name: string; color?: Color },
  ): { group: SidebarItemGroup; created: boolean } {
    const { name } = request;
    const moving = requireItem(state, request.itemId, true);
    const pinned = sidebarGroupPinnedIds(state.items);
    let target = findSidebarItemGroupByName(state.groups, name);
    const created = !target;
    if (target) {
      const appendToTarget =
        state.sortMode === 'manual' &&
        !pinned.has(request.itemId) &&
        !target.memberIds.includes(request.itemId);
      moveBlock(
        state,
        moving,
        undefined,
        appendToTarget ? target.id : undefined,
      );
      state.groups = state.groups.map((group) => ({
        ...group,
        memberIds: group.memberIds.filter((item) => item !== request.itemId),
      }));
      state.groups
        .find((group) => group.id === target?.id)
        ?.memberIds.push(request.itemId);
    } else {
      state.groups = normalizeSidebarItemGroups(
        state.groups.map((group) => ({
          ...group,
          memberIds: group.memberIds.filter((item) => item !== request.itemId),
        })),
        state.inventory,
      );
      if (state.groups.length >= SIDEBAR_ITEM_GROUP_LIMIT)
        throw groupLimitReached();
      const color = request.color ?? pickSidebarItemGroupColor(state.groups);
      const label = resolveSidebarItemGroupLabel({
        name,
        others: state.groups,
      });
      target = {
        id: `grp-${randomUUID()}`,
        name: label.name,
        color,
        collapsed: false,
        ...(label.labelHidden ? { labelHidden: true } : {}),
        memberIds: [],
      };
      state.groups.push(target);
      state.groups
        .find((group) => group.id === target?.id)
        ?.memberIds.push(request.itemId);
    }
    state.groups = normalizeSidebarItemGroups(state.groups, state.inventory);
    if (state.sortMode === 'manual')
      state.order = normalizeGroupedOrder(state.order, state.groups, {
        stackUnits: state.units,
        pinnedItemIds: pinned,
      });
    const assigned = state.groups.find((group) => group.id === target?.id);
    if (!assigned) throw new Error('Sidebar group assignment did not complete');
    return { group: assigned, created };
  },
  create(
    state: State,
    request: {
      itemId: string;
      name?: string;
      color?: Color;
      labelHidden?: boolean;
    },
  ): SidebarItemGroup {
    requireItem(state, request.itemId, true);
    state.groups = normalizeSidebarItemGroups(
      state.groups.map((group) => ({
        ...group,
        memberIds: group.memberIds.filter((item) => item !== request.itemId),
      })),
      state.inventory,
    );
    if (state.groups.length >= SIDEBAR_ITEM_GROUP_LIMIT)
      throw groupLimitReached();
    const color = request.color ?? nextSidebarItemGroupColor(state.groups);
    const label = resolveSidebarItemGroupLabel({
      name: request.name,
      labelHidden: request.labelHidden,
      others: state.groups,
    });
    const group: SidebarItemGroup = {
      id: `grp-${randomUUID()}`,
      name: label.name,
      color,
      collapsed: false,
      ...(label.labelHidden ? { labelHidden: true } : {}),
      memberIds: [request.itemId],
    };
    state.groups.push(group);
    const normalized = normalizeSidebarItemGroups([group], state.inventory)[0];
    if (!normalized) throw itemNotGroupable();
    return normalized;
  },
  update(
    state: State,
    request: {
      groupId: string;
      name?: string;
      color?: Color;
      collapsed?: boolean;
      labelHidden?: boolean;
      keepWhenEmpty?: boolean;
    },
  ): void {
    const group = requireGroup(state, request.groupId);
    if (
      request.name !== undefined ||
      request.color !== undefined ||
      request.labelHidden !== undefined
    ) {
      const color = request.color ?? group.color;
      const label = resolveSidebarItemGroupLabel({
        name: request.name,
        labelHidden: request.labelHidden,
        previous: group,
        others: state.groups.filter((candidate) => candidate.id !== group.id),
      });
      group.name = label.name;
      group.color = color;
      if (label.labelHidden) group.labelHidden = true;
      else delete group.labelHidden;
    }
    if (request.collapsed !== undefined) group.collapsed = request.collapsed;
    if (request.keepWhenEmpty === true) group.keepWhenEmpty = true;
    else if (request.keepWhenEmpty === false) delete group.keepWhenEmpty;
  },
  ungroup(state: State, request: { groupId: string }): void {
    requireGroup(state, request.groupId);
    state.groups = state.groups.filter((group) => group.id !== request.groupId);
  },
  moveItem(
    state: State,
    request: {
      itemId: string;
      groupId: string | null;
      before?: string;
      after?: string;
    },
  ): void {
    const moving = requireItem(state, request.itemId, request.groupId !== null);
    const pinned = sidebarGroupPinnedIds(state.items);
    const target =
      request.groupId === null
        ? undefined
        : requireGroup(state, request.groupId);
    const appendToTarget =
      state.sortMode === 'manual' &&
      !pinned.has(request.itemId) &&
      request.before === undefined &&
      request.after === undefined &&
      target !== undefined &&
      !target.memberIds.includes(request.itemId);
    moveBlock(
      state,
      moving,
      request.before,
      appendToTarget ? target.id : request.after,
    );
    state.groups = state.groups.map((group) => ({
      ...group,
      memberIds: group.memberIds.filter((item) => item !== request.itemId),
    }));
    if (target)
      state.groups
        .find((group) => group.id === target.id)
        ?.memberIds.push(request.itemId);
    state.groups = normalizeSidebarItemGroups(state.groups, state.inventory);
    if (state.sortMode === 'manual')
      state.order = normalizeGroupedOrder(state.order, state.groups, {
        stackUnits: state.units,
        pinnedItemIds: pinned,
      });
  },
  moveGroup(
    state: State,
    request: { groupId: string; before?: string; after?: string },
  ): void {
    const group = requireGroup(state, request.groupId);
    const pinned = sidebarGroupPinnedIds(state.items);
    const moving = state.units
      .filter(
        (unit) =>
          !pinned.has(unit[0] ?? '') && group.memberIds.includes(unit[0] ?? ''),
      )
      .flatMap((unit) => unit.filter((id) => !pinned.has(id)));
    if (moving.length === 0) {
      if (isSidebarItemGroupWithoutInFlowMembers(group, pinned))
        moveEmptyGroup(state, group, request.before, request.after);
      return;
    }
    moveBlock(state, moving, request.before, request.after);
    if (state.sortMode === 'manual')
      state.order = normalizeGroupedOrder(state.order, state.groups, {
        stackUnits: state.units,
        pinnedItemIds: pinned,
      });
  },
};

export interface SidebarGroupTransactionScope {
  workspaceId: string;
  workEntries: boolean;
  sortMode: 'manual' | 'last-updated';
}

export interface SidebarGroupTransactionPorts {
  orderGroups: (
    state: Pick<SidebarGroupRegistryState, 'groups' | 'order'> & {
      pinnedIds?: ReadonlySet<string>;
    },
  ) => SidebarItemGroup[];
  assertPaired: () => void;
  paired: boolean;
  write?: typeof writeSidebarItemGroups;
}

export interface SidebarGroupTransaction<T, Item extends SidebarGroupItemRow> {
  apply: (
    items: readonly Item[],
    units: string[][],
    unstack?: SidebarGroupRegistryState['unstack'],
  ) => Promise<string[]>;
  afterWrite: (options?: SidebarItemGroupsWriteOptions) => Promise<void>;
  result: () => T;
}

export function createSidebarGroupTransaction<
  T,
  Item extends SidebarGroupItemRow,
>(
  resolved: SidebarGroupTransactionScope,
  operation: (state: SidebarGroupRegistryState<Item>) => T | Promise<T>,
  {
    orderGroups,
    assertPaired,
    paired,
    write = writeSidebarItemGroups,
  }: SidebarGroupTransactionPorts,
): SidebarGroupTransaction<T, Item> {
  let result: { value: T } | undefined;
  let pending:
    | { groups: SidebarItemGroup[]; inventory: SidebarGroupInventory }
    | undefined;
  const apply = async (
    items: readonly Item[],
    units: string[][],
    unstack?: SidebarGroupRegistryState['unstack'],
  ): Promise<string[]> => {
    const inventory = sidebarGroupInventory(
      sidebarGroupRegistryItems(items),
      units.flatMap((unit) => unit.slice(1)),
      resolved.workEntries ? undefined : resolved.workspaceId,
    );
    const pinned = sidebarGroupPinnedIds(items);
    const views = await readSidebarItemGroupsViews(
      resolved.workspaceId,
      inventory,
      paired ? { beforeQuarantine: assertPaired } : undefined,
    );
    const state: SidebarGroupRegistryState<Item> = {
      items,
      inventory,
      savedGroups: views.savedGroups,
      ...(resolved.workEntries
        ? {}
        : { savedReferenceWorkspaceId: resolved.workspaceId }),
      units,
      groups: views.groups,
      order: items.map(sidebarGroupItemId),
      sortMode: resolved.sortMode,
      ...(unstack ? { unstack } : {}),
    };
    state.groups = orderGroups({ ...state, pinnedIds: pinned });
    const previousCounts = new Map(
      state.groups.map((group) => [group.id, group.memberIds.length]),
    );
    result = { value: await operation(state) };
    assertPaired();
    for (const group of state.groups) {
      const previousCount = previousCounts.get(group.id);
      if (previousCount !== undefined)
        group.collapsed = resolveSidebarItemGroupCollapsed(
          group,
          previousCount,
        );
    }
    const written = normalizeSidebarItemGroups(state.groups, state.inventory);
    const order =
      state.sortMode === 'manual'
        ? normalizeGroupedOrder(state.order, written, {
            stackUnits: state.units,
            pinnedItemIds: pinned,
          })
        : state.order;
    pending = {
      groups: preserveSidebarItemGroupSavedReferences(
        anchorKeptSidebarItemGroups(written, order, {
          stackUnits: state.units,
          ineligibleItemIds: state.inventory.ineligibleItemIds,
          pinnedItemIds: pinned,
        }),
        state.savedGroups,
        state.inventory,
      ),
      inventory: state.inventory,
    };
    return order;
  };
  return {
    apply,
    afterWrite: async (options) => {
      if (pending)
        await write(
          resolved.workspaceId,
          pending.groups,
          pending.inventory,
          options,
        );
    },
    result: () => {
      if (!result) throw new Error('Sidebar group mutation did not complete');
      return result.value;
    },
  };
}

export async function decideSidebarGroupWorktrees<
  Row extends SidebarGroupWorktreeRow,
>(
  transaction: SidebarGroupTransaction<unknown, Row>,
  worktrees: readonly Row[],
  groupChildBranchesWithBase: boolean,
  stackUnits: (rows: readonly Row[], grouped: boolean) => string[][],
  commitOptions?: SidebarItemGroupsWriteOptions,
): Promise<{
  order: string[];
  commitMembership: () => Promise<void>;
  ungroupItemIds: string[];
}> {
  const ungroupItemIds = new Set<string>();
  const units = (): string[][] =>
    stackUnits(
      worktrees.map((item) =>
        ungroupItemIds.has(item.uuid)
          ? { ...item, branchGroupingOverride: 'ungroup' as const }
          : item,
      ),
      groupChildBranchesWithBase,
    );
  const order = await transaction.apply(worktrees, units(), (itemId) => {
    ungroupItemIds.add(itemId);
    return units();
  });
  return {
    order,
    commitMembership: () => transaction.afterWrite(commitOptions),
    ungroupItemIds: Array.from(ungroupItemIds),
  };
}
