import {
  anchorKeptSidebarItemGroups,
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
  ): Promise<{ entries: readonly { id: string }[] }>;
  /** The same group objects, sorted into left-nav order. */
  orderGroups(state: {
    groups: SidebarItemGroup[];
    order: string[];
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

/** Resolve a retained slot to the beginning of the block the UI displays. */
export function emptySlotIndex(
  order: readonly string[],
  groups: readonly SidebarItemGroup[],
  units: readonly string[][],
  anchor?: string,
): number {
  if (anchor === undefined) return order.length;
  const root = units.find((unit) => unit.includes(anchor))?.[0] ?? anchor;
  const owner = groups.find((group) => group.memberIds.includes(root));
  const roots = new Set(owner?.memberIds ?? [root]);
  const block = new Set(
    units.filter((unit) => roots.has(unit[0] ?? '')).flat(),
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
): void {
  if (
    !groups.some(
      (group) =>
        group.keepWhenEmpty &&
        group.memberIds.length === 0 &&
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
  const ineligible = new Set(inventory.ineligibleItemIds);
  for (const group of groups) {
    if (
      !group.keepWhenEmpty ||
      group.memberIds.length ||
      group.emptyAnchorId === undefined
    )
      continue;
    const slot = emptySlotIndex(
      previous,
      groups,
      previousUnits,
      group.emptyAnchorId,
    );
    const preceding = previous
      .slice(0, slot)
      .reverse()
      .find((id) => stable.has(id) && !ineligible.has(id));
    const start = preceding === undefined ? 0 : next.indexOf(preceding) + 1;
    const anchor = next.slice(start).find((id) => !ineligible.has(id));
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
  // Rows the registry keeps but could not read stay live, so a write never
  // prunes their membership or deletes the group they leave empty.
  const inventory = rowInventory;
  const envelope = await ports.readEnvelope(workspaceId);
  // Work Entry reconciliation runs before its canonical registry is replaced.
  if (previousUnits === undefined)
    previousUnits =
      envelope === undefined
        ? []
        : (await ports.readWorkEntries(workspaceId)).entries.map((entry) => [
            entry.id,
          ]);
  const previousOrder = previousUnits.flat();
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
  });
  const previousCounts = new Map(
    groups.map((group) => [group.id, group.memberIds.length]),
  );
  const live = new Set(inventory.liveItemIds);
  const ineligible = new Set(inventory.ineligibleItemIds);
  for (const group of groups) {
    if (group.emptyAnchorId === undefined || live.has(group.emptyAnchorId))
      continue;
    const previousIndex = previousOrder.indexOf(group.emptyAnchorId);
    delete group.emptyAnchorId;
    if (previousIndex < 0) continue;
    const anchor = previousOrder
      .slice(previousIndex + 1)
      .find((id) => live.has(id) && !ineligible.has(id));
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
      if (group.memberIds.length === 0) {
        // Earlier empty headers sharing this displayed slot stay above the new member.
        const rowOrder = rows.map(sidebarGroupItemId);
        const slot = emptySlotIndex(
          rowOrder,
          groups,
          units,
          group.emptyAnchorId,
        );
        for (const preceding of groups) {
          if (preceding === group) break;
          if (
            preceding.keepWhenEmpty &&
            preceding.memberIds.length === 0 &&
            emptySlotIndex(rowOrder, groups, units, preceding.emptyAnchorId) ===
              slot
          )
            preceding.emptyAnchorId = options.newItemId;
        }
      }
      group.memberIds.push(options.newItemId);
      let first = rows.findIndex(
        (row) =>
          group.memberIds.includes(sidebarGroupItemId(row)) &&
          sidebarGroupItemId(row) !== options.newItemId,
      );
      if (first < 0)
        first = emptySlotIndex(
          rows.map(sidebarGroupItemId),
          groups,
          units,
          group.emptyAnchorId,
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
  const manual =
    isBotProjectId(workspaceId) ||
    (await ports.readSortMode(workspaceId)) !== 'last-updated';
  const order = manual
    ? normalizeGroupedOrder(rows.map(sidebarGroupItemId), groups, {
        stackUnits: units,
      })
    : rows.map(sidebarGroupItemId);
  groups = anchorKeptSidebarItemGroups(groups, order, {
    stackUnits: units,
    ineligibleItemIds: inventory.ineligibleItemIds,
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
