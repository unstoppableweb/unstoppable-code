import {
  anchorKeptSidebarItemGroups,
  isSidebarItemGroupWithoutInFlowMembers,
  normalizeSidebarItemGroups,
  normalizeGroupedOrder,
  parseSidebarItemGroupsFile,
  resolveSidebarItemGroupCollapsed,
  type SidebarItemGroup,
  type SidebarItemGroupInventory,
} from '@canopy/protocol/sidebar';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { W5CommitRefusedError } from '../w5/commit-log/errors';
import type { W5CommitLogFileStore } from '../w5/commit-log-file-store';
import type { WorkEntryRegistryWriteOptions } from '../work-entries/repository';
import {
  sidebarGroupInventory,
  sidebarGroupSavedReferenceInventory,
  currentSidebarItemGroupViews,
  preserveSidebarItemGroupSavedReferences,
  SidebarItemGroupsVersionError,
  restoreSidebarItemGroupsEnvelope,
  type SidebarGroupRegistryReconciliation,
  type SidebarGroupRegistryItem,
  type SidebarGroupInventory,
} from './sidecar-store';

/** A worktree registry row, keyed by `uuid`. */
export interface SidebarGroupWorktreeRow {
  uuid: string;
  pinned?: boolean;
  hidden?: boolean;
}

/** A Work Entry registry row, keyed by `id`. */
export interface SidebarGroupWorkEntryRow {
  id: string;
  pinned?: boolean;
  hidden?: boolean;
}

/** What one reconcile reads and writes through the registry owner. */
export interface SidebarGroupReconcileIo {
  /** Refuses a malformed sidebar group id. */
  parseGroupId(groupId: string): void;
  readEnvelope(workspaceId: string): Promise<unknown>;
  write(
    workspaceId: string,
    groups: readonly SidebarItemGroup[],
    inventory: SidebarGroupInventory,
  ): Promise<void>;
  readSortMode(workspaceId: string): Promise<'manual' | 'last-updated'>;
  readWorkEntries(
    workspaceId: string,
  ): Promise<{ entries: readonly SidebarGroupWorkEntryRow[] }>;
  /** The same group objects, sorted into left-nav order. */
  orderGroups(state: {
    groups: SidebarItemGroup[];
    order: string[];
    pinnedIds?: ReadonlySet<string>;
  }): SidebarItemGroup[];
}

/**
 * What the registry owner supplies. Electron main wires its own readers and
 * the sidecar writer, so its list writes reconcile exactly as before.
 */
export interface SidebarGroupRegistryReconcilePorts<
  W extends SidebarGroupWorktreeRow,
> extends SidebarGroupReconcileIo {
  /** The `groupChildBranchesWithBase` preference. */
  readPreference(): Promise<boolean>;
  requireAppliedInventory(workspaceId: string): Promise<void>;
  /** Branch-stack units of worktree rows, root first. */
  stackUnits(
    rows: readonly W[],
    groupChildBranchesWithBase: boolean,
  ): string[][];
}

export type SidebarGroupItemRow =
  | SidebarGroupWorktreeRow
  | SidebarGroupWorkEntryRow;

export function sidebarGroupItemId(item: SidebarGroupItemRow): string {
  return 'uuid' in item ? item.uuid : item.id;
}

export function sidebarGroupPinnedIds(
  items: readonly SidebarGroupItemRow[],
): Set<string> {
  return new Set(
    items.filter((item) => item.pinned === true).map(sidebarGroupItemId),
  );
}

export function sidebarGroupRegistryItems(
  items: readonly SidebarGroupItemRow[],
): SidebarGroupRegistryItem[] {
  return items.map((item) => {
    const pinned = 'pinned' in item ? item.pinned : undefined;
    const hidden = 'hidden' in item ? item.hidden : undefined;
    return {
      id: sidebarGroupItemId(item),
      ...(pinned === undefined ? {} : { pinned }),
      ...(hidden === undefined ? {} : { hidden }),
    };
  });
}

export function orderedRows<T>(
  rows: T[],
  order: readonly string[],
  idOfRow: (row: T) => string,
): T[] {
  const byId = new Map(rows.map((row) => [idOfRow(row), row]));
  return order.map((itemId) => {
    const row = byId.get(itemId);
    if (!row) throw new Error('Sidebar order contains an unknown item');
    return row;
  });
}

export async function requireAppliedWorktreeInventory(
  store: W5CommitLogFileStore | undefined,
  workspaceId: string,
): Promise<void> {
  // Only explicitly injected legacy test stores have no commit log.
  if (!store) return;
  if (!store.capture) throw new Error('W5 inventory capture is unavailable');
  const { capture } = await store.capture({
    files: [{ kind: 'worktrees', workspaceId }],
    discoverWorkspaces: false,
  });
  const unresolved = capture.log.files.find(
    ({ file, state }) =>
      file.kind === 'worktrees' &&
      file.workspaceId === workspaceId &&
      state !== 'applied',
  );
  // Installed rows cannot disprove membership held by a saved decision.
  if (unresolved)
    throw new W5CommitRefusedError(
      'unapplied-change',
      'An earlier change to the worktree list has not finished saving.',
      { commitId: unresolved.commitId },
    );
}

/** Resolve a retained slot to the beginning of the unpinned block the UI displays. */
export function emptySlotIndex(
  order: readonly string[],
  groups: readonly SidebarItemGroup[],
  units: readonly string[][],
  anchor?: string,
  pinnedIds?: ReadonlySet<string>,
): number {
  if (anchor === undefined) return order.length;
  const root = pinnedIds?.has(anchor)
    ? anchor
    : (units.find((unit) => unit.includes(anchor))?.[0] ?? anchor);
  const owner = groups.find((group) => group.memberIds.includes(root));
  const candidateRoots = owner
    ? owner.memberIds.filter((id) => !pinnedIds?.has(id))
    : pinnedIds?.has(root)
      ? []
      : [root];
  if (candidateRoots.length === 0) {
    const anchorIndex = order.indexOf(anchor);
    if (anchorIndex >= 0 && pinnedIds) {
      const nextUnpinned = order.findIndex(
        (id, index) => index >= anchorIndex && !pinnedIds.has(id),
      );
      return nextUnpinned < 0 ? order.length : nextUnpinned;
    }
    return order.length;
  }
  const roots = new Set(candidateRoots);
  const block = new Set(
    units
      .filter((unit) => roots.has(unit[0] ?? ''))
      .flatMap((unit) => unit.filter((id) => !pinnedIds?.has(id))),
  );
  const index = order.findIndex((id) => block.has(id) || roots.has(id));
  return index < 0 ? order.length : index;
}

/** IDs left in relative order by a plain registry reorder (longest increasing subsequence). */
function stableRegistryIds(
  previous: readonly string[],
  next: readonly string[],
): Set<string> {
  const positions = new Map(previous.map((id, index) => [id, index]));
  const tails: number[] = [];
  const links = new Map<number, number>();
  for (let index = 0; index < next.length; index++) {
    const position = positions.get(next[index] ?? '');
    if (position === undefined) continue;
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      const tail = tails[mid];
      if (
        tail !== undefined &&
        (positions.get(next[tail] ?? '') ?? -1) < position
      )
        low = mid + 1;
      else high = mid;
    }
    links.set(index, tails[low - 1] ?? -1);
    tails[low] = index;
  }
  const stable = new Set<string>();
  for (
    let index = tails[tails.length - 1] ?? -1;
    index >= 0;
    index = links.get(index) ?? -1
  ) {
    const id = next[index];
    if (id !== undefined) stable.add(id);
  }
  return stable;
}

function retainSlotsThroughRegistryReorder(
  groups: SidebarItemGroup[],
  previous: readonly string[],
  next: readonly string[],
  inventory: SidebarItemGroupInventory,
  previousUnits: readonly string[][],
  previousPinnedIds: ReadonlySet<string>,
  pinnedIds: ReadonlySet<string>,
): void {
  if (
    !groups.some(
      (group) =>
        isSidebarItemGroupWithoutInFlowMembers(group, pinnedIds) &&
        group.emptyAnchorId !== undefined,
    )
  )
    return;
  const live = new Set(next);
  const comparable = previous.filter((id) => live.has(id));
  const old = new Set(previous);
  if (
    JSON.stringify(comparable) ===
    JSON.stringify(next.filter((id) => old.has(id)))
  )
    return;
  const stable = stableRegistryIds(previous, next);
  const previousNonFlow = new Set([
    ...previousUnits.flatMap((unit) => unit.slice(1)),
    ...previousPinnedIds,
  ]);
  const nonFlow = new Set([
    ...(inventory.ineligibleItemIds ?? []),
    ...pinnedIds,
  ]);
  for (const group of groups) {
    if (
      !isSidebarItemGroupWithoutInFlowMembers(group, pinnedIds) ||
      group.emptyAnchorId === undefined
    )
      continue;
    const slot = emptySlotIndex(
      previous,
      groups,
      previousUnits,
      group.emptyAnchorId,
      previousPinnedIds,
    );
    const preceding = previous
      .slice(0, slot)
      .reverse()
      .find(
        (id) => stable.has(id) && !previousNonFlow.has(id) && !nonFlow.has(id),
      );
    const start = preceding === undefined ? 0 : next.indexOf(preceding) + 1;
    const anchor = next.slice(start).find((id) => !nonFlow.has(id));
    delete group.emptyAnchorId;
    if (anchor !== undefined) group.emptyAnchorId = anchor;
  }
}

async function reconcileRegistry<T extends SidebarGroupItemRow>(
  ports: SidebarGroupReconcileIo,
  workspaceId: string,
  rows: T[],
  units: string[][],
  options?: WorkEntryRegistryWriteOptions,
  previousUnits?: string[][],
  retainedItemIds: readonly string[] = [],
  worktreeScope = false,
  requireAppliedInventory?: () => Promise<void>,
  previousRowsInput?: readonly SidebarGroupItemRow[],
): Promise<SidebarGroupRegistryReconciliation<T>> {
  if (options?.groupMutation) return { rows };
  if (options?.sidebarItemGroupId)
    ports.parseGroupId(options.sidebarItemGroupId);
  if (options?.sidebarItemGroupId && !options.newItemId)
    throw new Error('Created item ID is required for a sidebar group');
  const rowInventory = sidebarGroupInventory(
    sidebarGroupRegistryItems(rows),
    units.flatMap((unit) => unit.slice(1)),
    worktreeScope ? workspaceId : undefined,
    retainedItemIds,
  );
  const pinnedIds = sidebarGroupPinnedIds(rows);
  // Rows the registry keeps but could not read stay live, so a write never
  // prunes their membership or deletes the group they leave empty.
  const inventory = rowInventory;
  const envelope = await ports.readEnvelope(workspaceId);
  // Work Entry reconciliation runs before its canonical registry is replaced.
  let previousRows = previousRowsInput;
  if (previousUnits === undefined) {
    if (envelope === undefined) {
      previousRows = [];
      previousUnits = [];
    } else {
      const entries = (await ports.readWorkEntries(workspaceId)).entries;
      previousRows = entries;
      previousUnits = entries.map((entry) => [entry.id]);
    }
  }
  const previousPinnedIds =
    previousRows === undefined
      ? new Set<string>()
      : sidebarGroupPinnedIds(previousRows);
  const previousNonFlow = new Set([
    ...previousUnits.flatMap((unit) => unit.slice(1)),
    ...previousPinnedIds,
  ]);
  const previousOrder =
    previousRows !== undefined
      ? previousRows.map(sidebarGroupItemId)
      : previousUnits.flat();
  const previousRootOf = new Map<string, string>();
  for (const unit of previousUnits) {
    if (unit[0]) {
      for (const id of unit) previousRootOf.set(id, unit[0]);
    }
  }
  // This first parse historically keeps ineligible rows until the final
  // normalization below, so preserve that staging while projecting IDs.
  // Previous rows' saved references resolve too, so a removed root keeps its
  // membership until its children are promoted; liveness stays next-only.
  const reconciliationInventory = {
    ...sidebarGroupInventory(
      sidebarGroupRegistryItems(rows),
      [],
      worktreeScope ? workspaceId : undefined,
      [...retainedItemIds, ...previousOrder],
    ),
    liveItemIds: inventory.liveItemIds,
    ineligibleItemIds: [],
  };
  const parsed = parseSidebarItemGroupsFile(
    envelope,
    sidebarGroupSavedReferenceInventory(reconciliationInventory, previousOrder),
  );
  if (parsed.status === 'unsupported-version') {
    if (options?.sidebarItemGroupId)
      throw new SidebarItemGroupsVersionError(parsed.version);
    return { rows };
  }
  const savedGroups = parsed.status === 'ok' ? parsed.value.groups : [];
  let groups = ports.orderGroups({
    groups: currentSidebarItemGroupViews(
      savedGroups,
      reconciliationInventory,
      previousOrder,
    ),
    order: previousOrder,
    pinnedIds: previousPinnedIds,
  });
  const lastPreviousInFlowIndex = new Map<string, number>();
  for (const group of groups) {
    const members = new Set(group.memberIds);
    let lastIndex = -1;
    previousOrder.forEach((id, index) => {
      const root = previousRootOf.get(id) ?? id;
      if (
        !previousPinnedIds.has(id) &&
        !previousNonFlow.has(root) &&
        members.has(root)
      ) {
        lastIndex = index;
      }
    });
    lastPreviousInFlowIndex.set(group.id, lastIndex);
  }
  const previousCounts = new Map(
    groups.map((group) => [group.id, group.memberIds.length]),
  );
  const live = new Set(inventory.liveItemIds);
  const nonFlow = new Set([
    ...(inventory.ineligibleItemIds ?? []),
    ...pinnedIds,
  ]);
  for (const group of groups) {
    if (group.emptyAnchorId === undefined || live.has(group.emptyAnchorId))
      continue;
    const previousIndex = previousOrder.indexOf(group.emptyAnchorId);
    delete group.emptyAnchorId;
    if (previousIndex < 0) continue;
    const anchor = previousOrder
      .slice(previousIndex + 1)
      .find((id) => live.has(id) && !nonFlow.has(id));
    if (anchor !== undefined) group.emptyAnchorId = anchor;
  }
  for (const group of groups) {
    for (const previous of previousUnits) {
      if (!group.memberIds.includes(previous[0] ?? '')) continue;
      for (const item of previous.slice(1)) {
        if (
          units.some((unit) => unit[0] === item) &&
          !group.memberIds.includes(item)
        )
          group.memberIds.push(item);
      }
    }
  }
  retainSlotsThroughRegistryReorder(
    groups,
    previousOrder,
    rows.map(sidebarGroupItemId),
    inventory,
    previousUnits,
    previousPinnedIds,
    pinnedIds,
  );
  const creationItemId = options?.newItemId;
  const creationMembershipChanged =
    Boolean(options?.sidebarItemGroupId) ||
    (creationItemId !== undefined &&
      groups.some((group) => group.memberIds.includes(creationItemId)));
  if (options?.newItemId) {
    const group = groups.find(
      (candidate) => candidate.id === options.sidebarItemGroupId,
    );
    if (
      options.sidebarItemGroupId &&
      (!group || inventory.ineligibleItemIds?.includes(options.newItemId))
    )
      throw new Error('Creation sidebar item group is unavailable');
    // Root creation also reuses empty entries. Clear their old membership;
    // only an explicit group destination attaches the acknowledged row.
    for (const existing of groups)
      existing.memberIds = existing.memberIds.filter(
        (id) => id !== options.newItemId,
      );
    if (group) {
      if (isSidebarItemGroupWithoutInFlowMembers(group, pinnedIds)) {
        // Earlier empty headers sharing this displayed slot stay above the new member.
        const rowOrder = rows.map(sidebarGroupItemId);
        const slot = emptySlotIndex(
          rowOrder,
          groups,
          units,
          group.emptyAnchorId,
          pinnedIds,
        );
        for (const preceding of groups) {
          if (preceding === group) break;
          if (
            isSidebarItemGroupWithoutInFlowMembers(preceding, pinnedIds) &&
            emptySlotIndex(
              rowOrder,
              groups,
              units,
              preceding.emptyAnchorId,
              pinnedIds,
            ) === slot
          )
            preceding.emptyAnchorId = options.newItemId;
        }
      }
      group.memberIds.push(options.newItemId);
      let first = rows.findIndex(
        (row) =>
          row.pinned !== true &&
          group.memberIds.includes(sidebarGroupItemId(row)) &&
          sidebarGroupItemId(row) !== options.newItemId,
      );
      if (first < 0)
        first = emptySlotIndex(
          rows.map(sidebarGroupItemId),
          groups,
          units,
          group.emptyAnchorId,
          pinnedIds,
        );
      if (first < 0) first = rows.length;
      const created = rows.find(
        (row) => sidebarGroupItemId(row) === options.newItemId,
      );
      if (!created) throw new Error('Created sidebar item is unavailable');
      const createdIndex = rows.indexOf(created);
      rows = rows.filter(
        (row) => sidebarGroupItemId(row) !== options.newItemId,
      );
      rows.splice(
        Math.max(0, first - (createdIndex < first ? 1 : 0)),
        0,
        created,
      );
    }
  }
  groups = normalizeSidebarItemGroups(groups, inventory);
  for (const group of groups) {
    const previousCount = previousCounts.get(group.id);
    if (previousCount !== undefined)
      group.collapsed = resolveSidebarItemGroupCollapsed(group, previousCount);
  }
  const nextRootOf = new Map<string, string>();
  const nextUnitByRoot = new Map<string, readonly string[]>();
  for (const unit of units) {
    const root = unit[0];
    if (root) {
      nextUnitByRoot.set(
        root,
        pinnedIds.has(root) ? [root] : unit.filter((id) => !pinnedIds.has(id)),
      );
      for (const id of unit) nextRootOf.set(id, root);
    }
  }
  for (const group of groups) {
    const lastIndex = lastPreviousInFlowIndex.get(group.id) ?? -1;
    if (
      lastIndex < 0 ||
      group.emptyAnchorId !== undefined ||
      !isSidebarItemGroupWithoutInFlowMembers(group, pinnedIds)
    ) {
      continue;
    }
    const members = new Set(group.memberIds);
    const anchor = previousOrder
      .slice(lastIndex + 1)
      .find(
        (id) =>
          live.has(id) &&
          !nonFlow.has(id) &&
          !members.has(nextRootOf.get(id) ?? id),
      );
    if (anchor !== undefined) group.emptyAnchorId = anchor;
  }
  const manual =
    isBotProjectId(workspaceId) ||
    (await ports.readSortMode(workspaceId)) !== 'last-updated';
  let baseOrder = rows.map(sidebarGroupItemId);
  if (manual) {
    for (const group of groups) {
      const hadPreviousInFlowMember =
        (lastPreviousInFlowIndex.get(group.id) ?? -1) >= 0;
      if (
        hadPreviousInFlowMember ||
        (previousOrder.length === 0 && group.emptyAnchorId === undefined)
      ) {
        continue;
      }
      const returningRoots = group.memberIds.filter(
        (id) => id !== options?.newItemId && live.has(id) && !nonFlow.has(id),
      );
      if (returningRoots.length === 0) continue;
      const returningSet = new Set(returningRoots);
      const returningUnitIds = baseOrder
        .filter((id) => returningSet.has(id))
        .flatMap((rootId) => [...(nextUnitByRoot.get(rootId) ?? [rootId])]);
      if (returningUnitIds.length === 0) continue;
      const movingIds = new Set(returningUnitIds);
      const remainder = baseOrder.filter((id) => !movingIds.has(id));
      const slot = emptySlotIndex(
        remainder,
        groups,
        units,
        group.emptyAnchorId,
        pinnedIds,
      );
      const firstReturningId = returningUnitIds[0];
      if (firstReturningId !== undefined) {
        for (const preceding of groups) {
          if (preceding === group) break;
          if (
            isSidebarItemGroupWithoutInFlowMembers(preceding, pinnedIds) &&
            emptySlotIndex(
              remainder,
              groups,
              units,
              preceding.emptyAnchorId,
              pinnedIds,
            ) === slot
          ) {
            preceding.emptyAnchorId = firstReturningId;
          }
        }
      }
      remainder.splice(slot, 0, ...returningUnitIds);
      baseOrder = remainder;
    }
  }
  const order = manual
    ? normalizeGroupedOrder(baseOrder, groups, {
        stackUnits: units,
        pinnedItemIds: pinnedIds,
      })
    : baseOrder;
  groups = anchorKeptSidebarItemGroups(groups, order, {
    stackUnits: units,
    ineligibleItemIds: inventory.ineligibleItemIds,
    pinnedItemIds: pinnedIds,
  });
  const savedCurrentGroups = preserveSidebarItemGroupSavedReferences(
    groups,
    savedGroups,
    inventory,
  );
  const changed =
    JSON.stringify(envelope) !==
      JSON.stringify({ version: 1, groups: savedCurrentGroups }) &&
    (envelope !== undefined || savedCurrentGroups.length > 0);
  // Metadata-only registry writes need no sidecar completeness evidence.
  if (changed) await requireAppliedInventory?.();
  const persist = changed
    ? (): Promise<void> =>
        ports.write(workspaceId, savedCurrentGroups, inventory)
    : undefined;
  // Creation membership must precede first visibility. Lifecycle pruning can
  // wait until its registry succeeds, so a failed pin/archive loses nothing.
  const reconciliation: SidebarGroupRegistryReconciliation<T> =
    creationMembershipChanged
      ? {
          rows,
          beforeWrite: persist,
          rollback: changed
            ? (): Promise<void> =>
                restoreSidebarItemGroupsEnvelope(workspaceId, envelope)
            : undefined,
        }
      : { rows, afterWrite: persist };
  if (!manual) return reconciliation;
  return {
    ...reconciliation,
    rows: groups.length ? orderedRows(rows, order, sidebarGroupItemId) : rows,
  };
}

/** The worktree and Work Entry registry reconcilers over the host's ports. */
export function createSidebarGroupRegistryReconcilers<
  W extends SidebarGroupWorktreeRow,
  E extends SidebarGroupWorkEntryRow,
>(
  ports: SidebarGroupRegistryReconcilePorts<W>,
): {
  worktrees: (
    workspaceId: string,
    current: W[],
    next: W[],
    options?: WorkEntryRegistryWriteOptions,
    retainedItemIds?: readonly string[],
  ) => Promise<SidebarGroupRegistryReconciliation<W>>;
  workEntries: (
    workspaceId: string,
    entries: E[],
    options?: WorkEntryRegistryWriteOptions,
  ) => Promise<SidebarGroupRegistryReconciliation<E>>;
} {
  return {
    worktrees: async (workspaceId, current, next, options, retainedItemIds) => {
      const groupChildBranchesWithBase = await ports.readPreference();
      return reconcileRegistry(
        ports,
        workspaceId,
        next,
        ports.stackUnits(next, groupChildBranchesWithBase),
        options,
        ports.stackUnits(current, groupChildBranchesWithBase),
        retainedItemIds,
        true,
        () => ports.requireAppliedInventory(workspaceId),
        current,
      );
    },
    workEntries: (workspaceId, entries, options) =>
      reconcileRegistry(
        ports,
        workspaceId,
        entries,
        entries.map((entry) => [entry.id]),
        options,
      ),
  };
}
