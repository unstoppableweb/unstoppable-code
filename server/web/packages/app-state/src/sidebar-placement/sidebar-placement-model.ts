import {
  anchorKeptSidebarItemGroups,
  isSidebarItemGroupRetained,
  isSidebarItemGroupWithoutInFlowMembers,
  normalizeGroupedOrder,
  resolveSidebarItemGroupCollapsed,
} from '@canopy/protocol/sidebar';
import type {
  SidebarItemGroup,
  SidebarItemGroupMoveItemRequest,
  SidebarItemGroupMoveRequest,
} from '@canopy/protocol/sidebar';

/**
 * The one sortable-list move every sidebar list makes: `activeId` takes
 * `overId`'s index, the rows between shifting by one. `null` when either is
 * missing or they are the same row.
 */
export function moveInOrder(
  order: readonly string[],
  activeId: string,
  overId: string,
): string[] | null {
  const from = order.indexOf(activeId);
  const to = order.indexOf(overId);
  if (from < 0 || to < 0 || from === to) return null;
  const result = [...order];
  result.splice(from, 1);
  result.splice(to, 0, activeId);
  return result;
}

/** Membership projection shared by hosts; validation and collapse policy stay with the caller. */
export function moveSidebarItemMembership<T extends SidebarItemGroup>(
  groups: readonly T[],
  itemId: string,
  groupId: string | null,
): T[] {
  return groups.map((group) => ({
    ...group,
    memberIds:
      group.id === groupId
        ? [...group.memberIds.filter((id) => id !== itemId), itemId]
        : group.memberIds.filter((id) => id !== itemId),
  }));
}

export interface SidebarPlacementSnapshot {
  readonly order: readonly string[];
  readonly groups: readonly SidebarItemGroup[];
  readonly movableItemIds: ReadonlySet<string>;
  /** Pinned root ids that accept membership-only edits while keeping their pinned slots. */
  readonly pinnedItemIds?: ReadonlySet<string>;
  /**
   * A code project's branch stacks, root first, as the writer groups them:
   * a stack's rows move with its root. Omitted: every row stands alone.
   */
  readonly stackUnits?: readonly (readonly string[])[];
}
export interface SidebarPlacementIntent {
  readonly id: number;
  readonly generation: number;
  readonly request: SidebarItemGroupMoveItemRequest;
  readonly membershipOnly: boolean;
  readonly status: 'queued' | 'saving' | 'acknowledged' | 'uncertain';
}

export function validSidebarPlacement(
  snapshot: SidebarPlacementSnapshot,
  request: SidebarItemGroupMoveItemRequest,
): boolean {
  const anchor = request.before ?? request.after;
  const itemPinned = snapshot.pinnedItemIds?.has(request.itemId) === true;
  if (itemPinned) {
    return (
      snapshot.order.includes(request.itemId) &&
      (anchor === undefined ||
        (anchor !== request.itemId &&
          snapshot.pinnedItemIds?.has(anchor) === true &&
          snapshot.order.includes(anchor))) &&
      (request.groupId === null ||
        snapshot.groups.some((group) => group.id === request.groupId))
    );
  }
  return (
    snapshot.movableItemIds.has(request.itemId) &&
    snapshot.order.includes(request.itemId) &&
    (anchor === undefined ||
      (anchor !== request.itemId &&
        snapshot.movableItemIds.has(anchor) &&
        snapshot.order.includes(anchor))) &&
    (request.groupId === null ||
      snapshot.groups.some((group) => group.id === request.groupId))
  );
}

/** Mirror the existing writer's row/empty-block placement without changing persistence. */
function placeManualItem(
  order: readonly string[],
  groups: readonly SidebarItemGroup[],
  request: SidebarItemGroupMoveItemRequest,
  pinnedItemIds?: ReadonlySet<string>,
): string[] {
  if (
    pinnedItemIds?.has(request.itemId) &&
    request.before === undefined &&
    request.after === undefined
  )
    return [...order];
  const anchor = request.before ?? request.after;
  const target = groups.find((group) => group.id === request.groupId);
  if (
    anchor === undefined &&
    (!target || target.memberIds.includes(request.itemId))
  )
    return [...order];
  const rest = order.filter((id) => id !== request.itemId);
  let index: number;
  if (anchor !== undefined)
    index = rest.indexOf(anchor) + (request.after === undefined ? 0 : 1);
  else {
    const members = new Set(
      target?.memberIds.filter((id) => !pinnedItemIds?.has(id)),
    );
    let lastMember = -1;
    rest.forEach((id, candidateIndex) => {
      if (members.has(id)) lastMember = candidateIndex;
    });
    if (lastMember >= 0) index = lastMember + 1;
    else if (
      target !== undefined &&
      isSidebarItemGroupWithoutInFlowMembers(target, pinnedItemIds)
    ) {
      const retainedAnchor = target.emptyAnchorId;
      const owner = groups.find(
        (group) =>
          retainedAnchor !== undefined &&
          group.memberIds.includes(retainedAnchor),
      );
      const roots = new Set(
        owner
          ? owner.memberIds.filter((id) => !pinnedItemIds?.has(id))
          : retainedAnchor === undefined || pinnedItemIds?.has(retainedAnchor)
            ? []
            : [retainedAnchor],
      );
      const slot = order.findIndex((id) => roots.has(id));
      const source = order.indexOf(request.itemId);
      index = slot < 0 ? rest.length : slot - (source < slot ? 1 : 0);
    } else {
      return [...order];
    }
  }
  rest.splice(index, 0, request.itemId);
  return rest;
}

/** Replay interface intents over authoritative inventory; never manufacture rows or groups. */
export function projectPlacements(
  confirmed: SidebarPlacementSnapshot,
  pending: readonly SidebarPlacementIntent[],
): SidebarPlacementSnapshot {
  const stackUnits = confirmed.stackUnits;
  const pinnedItemIds = confirmed.pinnedItemIds;
  let order = [...confirmed.order];
  let groups = anchorKeptSidebarItemGroups(confirmed.groups, order, {
    ineligibleItemIds: order.filter((id) => !confirmed.movableItemIds.has(id)),
    pinnedItemIds,
    stackUnits,
  })
    .map((group) => ({
      ...group,
      memberIds: group.memberIds.filter((id) => confirmed.order.includes(id)),
    }))
    .filter(isSidebarItemGroupRetained);
  for (const intent of pending) {
    const request = intent.request;
    if (!validSidebarPlacement({ ...confirmed, order, groups }, request))
      continue;
    const before = groups;
    groups = moveSidebarItemMembership(groups, request.itemId, request.groupId)
      .map((group) => ({
        ...group,
        collapsed: resolveSidebarItemGroupCollapsed(
          group,
          before.find((previous) => previous.id === group.id)?.memberIds
            .length ?? 0,
        ),
      }))
      .filter(isSidebarItemGroupRetained);
    if (!intent.membershipOnly)
      order = normalizeGroupedOrder(
        placeManualItem(order, before, request, pinnedItemIds),
        groups,
        { stackUnits, pinnedItemIds },
      );
    groups = anchorKeptSidebarItemGroups(groups, order, {
      ineligibleItemIds: order.filter(
        (id) => !confirmed.movableItemIds.has(id),
      ),
      pinnedItemIds,
      stackUnits,
    });
  }
  return {
    order,
    groups,
    movableItemIds: confirmed.movableItemIds,
    ...(pinnedItemIds === undefined ? {} : { pinnedItemIds }),
    ...(stackUnits === undefined ? {} : { stackUnits }),
  };
}

/** Unpinned rows a group's in-flow block holds now, in `order`. */
function blockRows(
  order: readonly string[],
  group: SidebarItemGroup,
  pinnedItemIds?: ReadonlySet<string>,
): string[] {
  const members = new Set(group.memberIds);
  return order.filter((id) => !pinnedItemIds?.has(id) && members.has(id));
}

/** A group move needs its group and an anchor beside another block. */
export function validSidebarGroupMove(
  snapshot: SidebarPlacementSnapshot,
  request: Pick<SidebarItemGroupMoveRequest, 'groupId' | 'before' | 'after'>,
): boolean {
  const group = snapshot.groups.find((entry) => entry.id === request.groupId);
  const anchor = request.before ?? request.after;
  if (!group || anchor === undefined || anchor === group.id) return false;
  if (snapshot.groups.some((entry) => entry.id === anchor)) return true;
  return (
    snapshot.movableItemIds.has(anchor) &&
    snapshot.order.includes(anchor) &&
    !group.memberIds.includes(anchor)
  );
}

/**
 * Where a moved group lands before its writer answers, as the writer places
 * it: the group's unpinned block, in its own order, beside the anchor's block.
 * An empty kept group has no rows; its anchor row is its slot.
 */
export function projectSidebarGroupMove(
  snapshot: SidebarPlacementSnapshot,
  request: Pick<SidebarItemGroupMoveRequest, 'groupId' | 'before' | 'after'>,
): SidebarPlacementSnapshot {
  if (!validSidebarGroupMove(snapshot, request)) return snapshot;
  const { order, groups, pinnedItemIds } = snapshot;
  const group = groups.find((entry) => entry.id === request.groupId);
  const anchor = request.before ?? request.after;
  if (!group || anchor === undefined) return snapshot;
  const anchorGroup = groups.find((entry) => entry.id === anchor);
  const anchorRows = anchorGroup
    ? blockRows(order, anchorGroup, pinnedItemIds)
    : [anchor];
  const ineligibleItemIds = order.filter(
    (id) => !snapshot.movableItemIds.has(id),
  );
  const moving = blockRows(order, group, pinnedItemIds);
  if (moving.length === 0) {
    if (!isSidebarItemGroupWithoutInFlowMembers(group, pinnedItemIds))
      return snapshot;
    const nonFlow = new Set([...ineligibleItemIds, ...(pinnedItemIds ?? [])]);
    let emptyAnchorId: string | undefined;
    if (request.before !== undefined)
      emptyAnchorId = anchorRows[0] ?? anchorGroup?.emptyAnchorId;
    else {
      const last = anchorRows[anchorRows.length - 1];
      const taken = new Set(anchorRows);
      emptyAnchorId =
        last === undefined
          ? anchorGroup?.emptyAnchorId
          : order
              .slice(order.indexOf(last) + 1)
              .find((id) => !nonFlow.has(id) && !taken.has(id));
    }
    return {
      ...snapshot,
      groups: groups.map((entry) => {
        if (entry.id !== group.id) return entry;
        const moved = { ...entry };
        delete moved.emptyAnchorId;
        return emptyAnchorId === undefined
          ? moved
          : { ...moved, emptyAnchorId };
      }),
    };
  }
  // Kept empty and all-pinned groups hold a slot in the order, as the writer
  // moves blocks around them: an empty anchor group is that slot.
  const emptyGroups = groups.filter(
    (entry) =>
      entry.id !== group.id &&
      isSidebarItemGroupWithoutInFlowMembers(entry, pinnedItemIds) &&
      blockRows(order, entry, pinnedItemIds).length === 0,
  );
  const emptyIds = new Set(emptyGroups.map((entry) => entry.id));
  const movingIds = new Set(moving);
  const rest = withEmptyGroupSlots(
    order,
    groups,
    emptyGroups,
    pinnedItemIds,
  ).filter((id) => !movingIds.has(id));
  const targets =
    anchorGroup && emptyIds.has(anchorGroup.id) ? [anchorGroup.id] : anchorRows;
  const positions = targets
    .map((id) => rest.indexOf(id))
    .filter((index) => index >= 0);
  if (positions.length === 0) return snapshot;
  const slot =
    request.before !== undefined
      ? Math.min(...positions)
      : Math.max(...positions) + 1;
  rest.splice(slot, 0, ...moving);
  // Each empty group now sits above the first movable row after its slot.
  const emptyAnchors = new Map(
    emptyGroups.map((entry) => [
      entry.id,
      rest
        .slice(rest.indexOf(entry.id) + 1)
        .find((id) => !emptyIds.has(id) && snapshot.movableItemIds.has(id)),
    ]),
  );
  // A stack's rows follow its root wherever the move put it.
  const placed = normalizeGroupedOrder(
    rest.filter((id) => !emptyIds.has(id)),
    groups,
    { stackUnits: snapshot.stackUnits, pinnedItemIds },
  );
  const reanchored = groups.map((entry) => {
    if (!emptyAnchors.has(entry.id)) return entry;
    const anchored = { ...entry };
    delete anchored.emptyAnchorId;
    const emptyAnchorId = emptyAnchors.get(entry.id);
    return emptyAnchorId === undefined
      ? anchored
      : { ...anchored, emptyAnchorId };
  });
  return {
    ...snapshot,
    order: placed,
    groups: anchorKeptSidebarItemGroups(reanchored, placed, {
      ineligibleItemIds,
      pinnedItemIds,
      stackUnits: snapshot.stackUnits,
    }),
  };
}

/**
 * The order with each kept empty group's id at its slot: above the first row
 * of the block holding its anchor, or last without one.
 */
function withEmptyGroupSlots(
  order: readonly string[],
  groups: readonly SidebarItemGroup[],
  emptyGroups: readonly SidebarItemGroup[],
  pinnedItemIds?: ReadonlySet<string>,
): string[] {
  if (emptyGroups.length === 0) return [...order];
  const slots = new Map<number, string[]>();
  for (const entry of emptyGroups) {
    const anchor = entry.emptyAnchorId;
    const owner =
      anchor === undefined
        ? undefined
        : groups.find((candidate) => candidate.memberIds.includes(anchor));
    const block = new Set(
      owner
        ? owner.memberIds.filter((id) => !pinnedItemIds?.has(id))
        : anchor === undefined || pinnedItemIds?.has(anchor)
          ? []
          : [anchor],
    );
    const found = order.findIndex((id) => block.has(id));
    const index = found < 0 ? order.length : found;
    slots.set(index, [...(slots.get(index) ?? []), entry.id]);
  }
  return order
    .flatMap((id, index) => [...(slots.get(index) ?? []), id])
    .concat(slots.get(order.length) ?? []);
}

/** The desktop shell and Remote Control project the same Work Entry indices. */
export interface SidebarPlacementChat {
  readonly workEntryId?: string;
  readonly projectLocalId?: string;
  readonly workEntryOrder?: number;
}

/** A code project's row as the shells list it; `order` sorts it. */
export interface SidebarPlacementWorktree {
  readonly localId: string;
  readonly workspaceLocalId: string;
  readonly order?: number;
}

/**
 * Shows each scope's placed order: a Cowork chat takes its index, and a code
 * project's rows take the order slots they already hold, in placed order, so
 * rows the order does not list keep their places among them.
 */
export function projectSidebarPlacementOrders<
  T extends {
    readonly standaloneChats: readonly SidebarPlacementChat[];
    readonly worktrees?: readonly SidebarPlacementWorktree[];
  },
>(snapshot: T, orders: Readonly<Record<string, readonly string[]>>): T {
  if (Object.keys(orders).length === 0) return snapshot;
  const ranks = new Map(
    Object.entries(orders).map(([scope, order]) => [
      scope,
      new Map(order.map((id, index) => [id, index])),
    ]),
  );
  let changed = false;
  const standaloneChats = snapshot.standaloneChats.map((chat) => {
    const index =
      chat.workEntryId === undefined
        ? undefined
        : ranks
            .get(`workspace:${chat.projectLocalId ?? ''}`)
            ?.get(chat.workEntryId);
    if (index === undefined || index === chat.workEntryOrder) return chat;
    changed = true;
    return { ...chat, workEntryOrder: index };
  });
  const slots = new Map<string, number>();
  const placed = new Map<string, SidebarPlacementWorktree[]>();
  for (const worktree of snapshot.worktrees ?? []) {
    const rank = ranks.get(`workspace:${worktree.workspaceLocalId}`);
    if (rank?.has(worktree.localId) !== true) continue;
    const rows = placed.get(worktree.workspaceLocalId) ?? [];
    rows.push(worktree);
    placed.set(worktree.workspaceLocalId, rows);
  }
  for (const [workspaceLocalId, rows] of placed) {
    const rank = ranks.get(`workspace:${workspaceLocalId}`);
    const order = rows.map((row, index) => row.order ?? index);
    order.sort((left, right) => left - right);
    [...rows]
      .sort(
        (left, right) =>
          (rank?.get(left.localId) ?? 0) - (rank?.get(right.localId) ?? 0),
      )
      .forEach((row, index) => {
        const slot = order[index];
        if (slot !== undefined)
          slots.set(`${workspaceLocalId}/${row.localId}`, slot);
      });
  }
  const worktrees = snapshot.worktrees?.map((worktree) => {
    const slot = slots.get(`${worktree.workspaceLocalId}/${worktree.localId}`);
    if (slot === undefined || slot === worktree.order) return worktree;
    changed = true;
    return { ...worktree, order: slot };
  });
  if (!changed) return snapshot;
  return worktrees === undefined
    ? { ...snapshot, standaloneChats }
    : { ...snapshot, standaloneChats, worktrees };
}
