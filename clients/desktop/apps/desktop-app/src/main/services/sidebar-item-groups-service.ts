import {
  reorderWorktreeGroupMembership,
  WorktreeUpdateRefusedError,
} from '../lib/worktree-update';
import { serializeWorkspaceMutation } from '../lib/chat-project-operation-queue';
import { readPreferencesFile } from '../lib/preferences-store';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { randomUUID } from 'node:crypto';
import {
  orderedSidebarItemGroups,
  sidebarItemGroupIds,
} from '@canopy/desktop-shared/lib/sidebar-item-group-actions';
import { z } from 'zod';
import {
  SIDEBAR_ITEM_GROUP_COLORS,
  anchorKeptSidebarItemGroups,
  SIDEBAR_ITEM_GROUP_LIMIT,
  findSidebarItemGroupByName,
  normalizeSidebarItemGroupName,
  normalizeSidebarItemGroups,
  normalizeGroupedOrder,
  nextSidebarItemGroupColor,
  pickSidebarItemGroupColor,
  resolveSidebarItemGroupLabel,
  resolveSidebarItemGroupCollapsed,
  type SidebarItemGroup,
  type SidebarItemGroupScope,
} from '@canopy/protocol/sidebar';
import type {
  CoworkWorkEntryData,
  WorktreeData,
} from '@canopy/desktop-shared/types';
import {
  readSidebarItemGroups,
  readSidebarItemGroupsViews,
  readSidebarItemGroupsEnvelope,
  writeSidebarItemGroups,
  sidebarGroupInventory,
  preserveSidebarItemGroupSavedReferences,
  sidebarGroupStackUnits,
  type SidebarItemGroupsWriteOptions,
  type SidebarGroupInventory,
} from '../lib/sidebar-item-groups';
import {
  readWorkspaceConfigDetailed,
  readWorkspaceWorktreesUnlocked,
  isWorkspaceWorktreeRecentlyRemoved,
  setWorktreeRegistryReconciler,
} from '../lib/workspace-persistence';
import {
  readWorkEntriesFileStrict,
  updateWorkEntryRegistry,
  setWorkEntryRegistryReconciler,
} from '../lib/cowork-work-entries';
import { resolveCoworkWorkspaceId } from '../lib/cowork-migration-map';
import { validateId } from '../lib/validation';
import { assertWritableScope } from '../lib/read-only-scope';
import { getW5IdentityStore } from '../lib/w5-commit-log-file-store';
import {
  createSidebarGroupRegistryReconcilers,
  emptySlotIndex,
  orderedRows,
  requireAppliedWorktreeInventory as requireAppliedW5WorktreeInventory,
  sidebarGroupItemId,
  sidebarGroupRegistryItems,
} from '@canopy/core-runtime/node/sidebar-groups/registry-reconcile';
import {
  assertSidebarChangeAuthorized,
  type ChatPairingCheck,
} from './chat-dispatch-authorization';

const id = z.string().transform((value) => {
  validateId(value, 'sidebar id');
  return value;
});
const groupId = id.transform((value) => {
  if (!value.startsWith('grp-')) throw new Error('Invalid group id prefix');
  validateId(value.slice(4), 'group id');
  return value;
});
const scopeSchema = z.union([
  z.object({ workspaceLocalId: id }).strict(),
  z.object({ appAdvisor: z.literal(true) }).strict(),
]);
const groupTarget = z.object({ scope: scopeSchema, groupId }).strict();
const createSchema = z
  .object({
    scope: scopeSchema,
    itemId: id,
    name: z.string().optional(),
    color: z.enum(SIDEBAR_ITEM_GROUP_COLORS).optional(),
    labelHidden: z.boolean().optional(),
  })
  .strict();
const assignNamedGroupSchema = z
  .object({
    scope: scopeSchema,
    itemId: id,
    name: z.string(),
    color: z.enum(SIDEBAR_ITEM_GROUP_COLORS).optional(),
  })
  .strict();

export type SidebarItemGroupRefusalCode =
  | 'group_limit_reached'
  | 'item_not_groupable'
  | 'group_not_found';

/** Thrown for refusals a caller may treat as best-effort; the message is unchanged from before it was typed. */
export class SidebarItemGroupRefusalError extends Error {
  constructor(
    readonly code: SidebarItemGroupRefusalCode,
    message: string,
  ) {
    super(message);
    this.name = 'SidebarItemGroupRefusalError';
  }
}

function groupLimitReached(): SidebarItemGroupRefusalError {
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
const updateSchema = groupTarget.extend({
  name: z.string().optional(),
  color: z.enum(SIDEBAR_ITEM_GROUP_COLORS).optional(),
  collapsed: z.boolean().optional(),
  labelHidden: z.boolean().optional(),
  keepWhenEmpty: z.boolean().optional(),
});
const anchors = { before: id.optional(), after: id.optional() };
const moveItemSchema = z
  .object({
    scope: scopeSchema,
    itemId: id,
    groupId: groupId.nullable(),
    ...anchors,
  })
  .strict()
  .refine((value) => !(value.before && value.after), 'Conflicting anchors');
const moveGroupSchema = groupTarget
  .extend(anchors)
  .refine((value) => !(value.before && value.after), 'Conflicting anchors');

interface RegistryState {
  items: readonly (WorktreeData | CoworkWorkEntryData)[];
  inventory: SidebarGroupInventory;
  savedGroups: SidebarItemGroup[];
  savedReferenceWorkspaceId?: string;
  units: string[][];
  groups: SidebarItemGroup[];
  order: string[];
  sortMode: 'manual' | 'last-updated';
  /** Branch-stack units with one more item unstacked from its base. */
  unstack?: (itemId: string) => string[][];
}

type SidebarGroupItemRow = WorktreeData | CoworkWorkEntryData;

async function resolveScope(scope: SidebarItemGroupScope): Promise<{
  workspaceId: string;
  workEntries: boolean;
  sortMode: 'manual' | 'last-updated';
}> {
  if (scope.appAdvisor === true)
    return {
      workspaceId: 'app-advisor',
      workEntries: true,
      sortMode: 'manual',
    };
  validateId(scope.workspaceLocalId, 'workspace id');
  assertWritableScope(scope.workspaceLocalId);
  const workspaceId = resolveCoworkWorkspaceId(scope.workspaceLocalId);
  assertWritableScope(workspaceId);
  const detailed = await readWorkspaceConfigDetailed(workspaceId);
  if (detailed.authority !== 'ok')
    throw new Error('Sidebar group project is unavailable');
  return {
    workspaceId,
    workEntries: detailed.config.type === 'cowork',
    sortMode:
      detailed.config.itemSortMode === 'last-updated'
        ? 'last-updated'
        : 'manual',
  };
}

/**
 * A remote caller's live pairing (CAN-8093): a paired main window's group
 * edit commits only while the session that sent it still holds the
 * pairing, checked inside the registry lock before anything is written.
 */
export interface SidebarItemGroupCommitOptions {
  readonly canCommit?: ChatPairingCheck;
}

/**
 * Pure snapshot read: does not wait behind `serializeWorkspaceMutation`, take a
 * registry write lock, reconcile the sidecar, or quarantine corrupt files.
 */
async function readSnapshot<T>(
  scope: SidebarItemGroupScope,
  operation: (state: RegistryState) => T,
): Promise<T> {
  const resolved = await resolveScope(scope);
  let items: readonly SidebarGroupItemRow[];
  let units: string[][];
  if (resolved.workEntries) {
    const entries = (await readWorkEntriesFileStrict(resolved.workspaceId))
      .entries;
    items = entries;
    units = entries.map((entry) => [entry.id]);
  } else {
    const [worktreesRead, preferences] = await Promise.all([
      readWorkspaceWorktreesUnlocked(resolved.workspaceId),
      readPreferencesFile(),
    ]);
    if (
      worktreesRead.authority === 'unreadable' ||
      worktreesRead.authority === 'partial'
    ) {
      throw new WorktreeUpdateRefusedError(
        'worktrees-unavailable',
        'Worktree registry is unavailable',
      );
    }
    // Match sidebar visibility without taking a write lock or persisting cleanup.
    const worktrees = worktreesRead.worktrees.filter(
      (item) =>
        !isWorkspaceWorktreeRecentlyRemoved(
          resolved.workspaceId,
          item.uuid,
          item.createdAt,
        ),
    );
    items = worktrees;
    units = sidebarGroupStackUnits(
      worktrees,
      preferences.groupChildBranchesWithBase,
    );
  }
  const inventory = sidebarGroupInventory(
    sidebarGroupRegistryItems(items),
    units.flatMap((unit) => unit.slice(1)),
    resolved.workEntries ? undefined : resolved.workspaceId,
  );
  const views = await readSidebarItemGroupsViews(
    resolved.workspaceId,
    inventory,
    { readOnly: true },
  );
  const state: RegistryState = {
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
  };
  state.groups = navOrderedGroups(state);
  return operation(state);
}

async function transaction<T>(
  scope: SidebarItemGroupScope,
  operation: (state: RegistryState) => T | Promise<T>,
  canCommit?: ChatPairingCheck,
): Promise<T> {
  return serializeWorkspaceMutation(() =>
    registryTransaction(scope, operation, canCommit),
  );
}

function requireAppliedWorktreeInventory(workspaceId: string): Promise<void> {
  return requireAppliedW5WorktreeInventory(getW5IdentityStore(), workspaceId);
}

async function registryTransaction<T>(
  scope: SidebarItemGroupScope,
  operation: (state: RegistryState) => T | Promise<T>,
  canCommit?: ChatPairingCheck,
): Promise<T> {
  const resolved = await resolveScope(scope);
  let result: { value: T } | undefined;
  let pending:
    | { groups: SidebarItemGroup[]; inventory: SidebarGroupInventory }
    | undefined;
  const apply = async (
    items: readonly (WorktreeData | CoworkWorkEntryData)[],
    units: string[][],
    unstack?: RegistryState['unstack'],
  ): Promise<string[]> => {
    const inventory = sidebarGroupInventory(
      sidebarGroupRegistryItems(items),
      units.flatMap((unit) => unit.slice(1)),
      resolved.workEntries ? undefined : resolved.workspaceId,
    );
    // A remote edit sets an unreadable group file aside only while its
    // session still holds the pairing: a refused edit changes no file
    // (CAN-8380).
    const views = await readSidebarItemGroupsViews(
      resolved.workspaceId,
      inventory,
      canCommit ? { beforeQuarantine: assertPaired } : undefined,
    );
    const state: RegistryState = {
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
    // A newly empty header keeps its position among existing empty headers.
    state.groups = navOrderedGroups(state);
    const previousCounts = new Map(
      state.groups.map((group) => [group.id, group.memberIds.length]),
    );
    result = { value: await operation(state) };
    // Decided inside the registry's lock, after every wait: an edit whose
    // remote session lost its pairing meanwhile writes nothing. The edit's
    // first file checks again just before it is installed: a work entry
    // list (`assertCanCommit` below), or a worktree list's group file
    // (`commitMembership` below); the other file is written after it.
    assertPaired();
    for (const group of state.groups) {
      const previousCount = previousCounts.get(group.id);
      if (previousCount !== undefined)
        group.collapsed = resolveSidebarItemGroupCollapsed(
          group,
          previousCount,
        );
    }
    // The operation may have unstacked its item, changing units and inventory.
    const written = normalizeSidebarItemGroups(state.groups, state.inventory);
    const order =
      state.sortMode === 'manual'
        ? normalizeGroupedOrder(state.order, written, {
            stackUnits: state.units,
          })
        : state.order;
    pending = {
      groups: preserveSidebarItemGroupSavedReferences(
        anchorKeptSidebarItemGroups(written, order, {
          stackUnits: state.units,
          ineligibleItemIds: state.inventory.ineligibleItemIds,
        }),
        state.savedGroups,
        state.inventory,
      ),
      inventory: state.inventory,
    };
    return order;
  };
  const assertPaired = (): void => assertSidebarChangeAuthorized(canCommit);
  const afterWrite = async (
    options?: SidebarItemGroupsWriteOptions,
  ): Promise<void> => {
    if (pending)
      await writeSidebarItemGroups(
        resolved.workspaceId,
        pending.groups,
        pending.inventory,
        options,
      );
  };
  if (resolved.workEntries) {
    await updateWorkEntryRegistry(
      resolved.workspaceId,
      async (entries) => {
        const order = await apply(
          entries,
          entries.map((entry) => [entry.id]),
        );
        return orderedRows(entries, order, (entry) => entry.id);
      },
      {
        afterWrite,
        groupMutation: true,
        requireAuthoritativeRead: true,
        ...(canCommit && { assertCanCommit: assertPaired }),
      },
    );
  } else {
    await reorderWorktreeGroupMembership({
      source: 'sidebar_item_groups',
      workspaceId: resolved.workspaceId,
      decide: async (worktrees) => {
        await requireAppliedWorktreeInventory(resolved.workspaceId);
        const preferences = await readPreferencesFile();
        const ungroupItemIds = new Set<string>();
        const stackUnits = (): string[][] =>
          sidebarGroupStackUnits(
            worktrees.map((item) =>
              ungroupItemIds.has(item.uuid)
                ? { ...item, branchGroupingOverride: 'ungroup' as const }
                : item,
            ),
            preferences.groupChildBranchesWithBase,
          );
        const order = await apply(worktrees, stackUnits(), (itemId) => {
          ungroupItemIds.add(itemId);
          return stackUnits();
        });
        return {
          order,
          // The group file is this edit's first write, and the worktree
          // list is written only after it: the pairing is checked again once
          // the file is staged, just before it is installed, so a session
          // that loses it meanwhile changes neither file.
          commitMembership: (): Promise<void> =>
            afterWrite({ beforeInstall: assertPaired }),
          ungroupItemIds: Array.from(ungroupItemIds),
        };
      },
    });
  }
  if (!result) throw new Error('Sidebar group mutation did not complete');
  return result.value;
}

function requireGroup(
  state: RegistryState,
  targetId: string,
): SidebarItemGroup {
  const group = state.groups.find((candidate) => candidate.id === targetId);
  if (!group)
    throw new SidebarItemGroupRefusalError(
      'group_not_found',
      'Sidebar item group no longer exists',
    );
  return group;
}

/**
 * A branch-stack child joining a group is first unstacked from its base, as
 * "Unstack from base" does, and carries its own descendants with it.
 */
function requireItem(
  state: RegistryState,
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
  return state.units.find((unit) => unit[0] === itemId) ?? [itemId];
}

/** Empty headers participate in a move without becoming registry rows. */
function orderWithEmptySlots(state: RegistryState): string[] {
  const slots = new Map<number, string[]>();
  for (const group of state.groups) {
    if (group.memberIds.length || !group.keepWhenEmpty) continue;
    const index = emptySlotIndex(
      state.order,
      state.groups,
      state.units,
      group.emptyAnchorId,
    );
    slots.set(index, [...(slots.get(index) ?? []), group.id]);
  }
  if (slots.size === 0) return state.order;
  return state.order
    .flatMap((id, index) => [...(slots.get(index) ?? []), id])
    .concat(slots.get(state.order.length) ?? []);
}

function applySlotOrder(state: RegistryState, order: string[]): void {
  const empty = state.groups.filter(
    (group) => group.keepWhenEmpty && group.memberIds.length === 0,
  );
  if (empty.length === 0) {
    state.order = order;
    return;
  }
  const live = new Set(state.inventory.liveItemIds);
  const ineligible = new Set(state.inventory.ineligibleItemIds);
  for (const group of empty) {
    const index = order.indexOf(group.id);
    if (index < 0) continue;
    const anchor = order
      .slice(index + 1)
      .find((id) => live.has(id) && !ineligible.has(id));
    delete group.emptyAnchorId;
    if (anchor !== undefined) group.emptyAnchorId = anchor;
  }
  empty.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  let emptyIndex = 0;
  state.groups = state.groups.map((group) =>
    group.keepWhenEmpty && group.memberIds.length === 0
      ? (empty[emptyIndex++] ?? group)
      : group,
  );
  state.order = order.filter((id) => live.has(id));
}

function moveBlock(
  state: RegistryState,
  moving: string[],
  before?: string,
  after?: string,
): void {
  if (!before && !after) return;
  const anchor = before ?? after;
  const group = state.groups.find((candidate) => candidate.id === anchor);
  const anchorIds = group
    ? state.units
        .filter((unit) => group.memberIds.includes(unit[0] ?? ''))
        .flat()
    : state.units.find((unit) => unit[0] === anchor);
  const targetIds = group && anchorIds?.length === 0 ? [group.id] : anchorIds;
  if (!targetIds?.length || targetIds.some((item) => moving.includes(item)))
    throw new Error('Invalid sidebar group move anchor');
  if (state.sortMode !== 'manual') return;
  const rest = orderWithEmptySlots(state).filter(
    (item) => !moving.includes(item),
  );
  const positions = targetIds.map((item) => rest.indexOf(item));
  const slot = before ? Math.min(...positions) : Math.max(...positions) + 1;
  rest.splice(slot, 0, ...moving);
  applySlotOrder(state, rest);
}

/** An empty group has no rows to move: its anchor is its slot. */
function moveEmptyGroup(
  state: RegistryState,
  group: SidebarItemGroup,
  before?: string,
  after?: string,
): void {
  moveBlock(state, [group.id], before, after);
}

/** The same group objects, sorted into left-nav order. */
function navOrderedGroups(
  state: Pick<RegistryState, 'groups' | 'order'>,
): SidebarItemGroup[] {
  const navOrder = orderedSidebarItemGroups(state.groups, state.order).map(
    (group) => group.id,
  );
  return [...state.groups].sort(
    (left, right) => navOrder.indexOf(left.id) - navOrder.indexOf(right.id),
  );
}

export const sidebarItemGroupsService = {
  describe: async (
    scope: SidebarItemGroupScope,
  ): Promise<Array<SidebarItemGroup & { order: number }>> =>
    readSnapshot(scopeSchema.parse(scope), (state) =>
      orderedSidebarItemGroups(state.groups, state.order),
    ),
  listItems: async (
    input: unknown,
  ): Promise<{
    group: SidebarItemGroup;
    items: Array<{
      id: string;
      name: string;
      kind: 'worktree' | 'work-entry';
      groupId: string;
      createdAt: string;
    }>;
  }> => {
    const request = groupTarget.parse(input);
    return readSnapshot(request.scope, (state) => {
      const group = requireGroup(state, request.groupId);
      const memberships = sidebarItemGroupIds(state.groups, state.units);
      return {
        group,
        items: state.items
          .filter(
            (item) => memberships.get(sidebarGroupItemId(item)) === group.id,
          )
          .map((item) => ({
            id: sidebarGroupItemId(item),
            name:
              'branchName' in item
                ? item.branchName
                : (item.title ?? item.summary?.title ?? ''),
            kind: 'branchName' in item ? 'worktree' : 'work-entry',
            groupId: group.id,
            createdAt: item.createdAt,
          })),
      };
    });
  },
  /** Left-nav order, so pickers list groups where the sidebar shows them. */
  list: async (scope: SidebarItemGroupScope): Promise<SidebarItemGroup[]> =>
    readSnapshot(scopeSchema.parse(scope), navOrderedGroups),
  create: async (
    input: unknown,
    { canCommit }: SidebarItemGroupCommitOptions = {},
  ): Promise<SidebarItemGroup> => {
    const request = createSchema.parse(input);
    return transaction(
      request.scope,
      (state) => {
        requireItem(state, request.itemId, true);
        state.groups = normalizeSidebarItemGroups(
          state.groups.map((group) => ({
            ...group,
            memberIds: group.memberIds.filter(
              (item) => item !== request.itemId,
            ),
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
        const normalized = normalizeSidebarItemGroups(
          [group],
          state.inventory,
        )[0];
        if (!normalized) throw itemNotGroupable();
        return normalized;
      },
      canCommit,
    );
  },
  update: async (
    input: unknown,
    { canCommit }: SidebarItemGroupCommitOptions = {},
  ): Promise<void> => {
    const request = updateSchema.parse(input);
    await transaction(
      request.scope,
      (state) => {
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
            others: state.groups.filter(
              (candidate) => candidate.id !== group.id,
            ),
          });
          group.name = label.name;
          group.color = color;
          if (label.labelHidden) group.labelHidden = true;
          else delete group.labelHidden;
        }
        if (request.collapsed !== undefined)
          group.collapsed = request.collapsed;
        if (request.keepWhenEmpty === true) group.keepWhenEmpty = true;
        else if (request.keepWhenEmpty === false) delete group.keepWhenEmpty;
      },
      canCommit,
    );
  },
  assignItemToNamedGroup: async (
    input: unknown,
  ): Promise<{ group: SidebarItemGroup; created: boolean }> => {
    const request = assignNamedGroupSchema.parse(input);
    const name = normalizeSidebarItemGroupName(request.name);
    if (!name) throw new Error('Sidebar item group name is required');
    return transaction(request.scope, (state) => {
      const moving = requireItem(state, request.itemId, true);
      // Duplicate names resolve to the group the nav and pickers show first.
      let target = findSidebarItemGroupByName(navOrderedGroups(state), name);
      const created = !target;
      if (target) {
        const appendToTarget =
          state.sortMode === 'manual' &&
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
            memberIds: group.memberIds.filter(
              (item) => item !== request.itemId,
            ),
          })),
          state.inventory,
        );
        if (state.groups.length >= SIDEBAR_ITEM_GROUP_LIMIT)
          throw groupLimitReached();
        // Color applies only to a group created here; an existing group keeps its own.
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
        });
      const assigned = state.groups.find((group) => group.id === target?.id);
      if (!assigned)
        throw new Error('Sidebar group assignment did not complete');
      return { group: assigned, created };
    });
  },
  ungroup: async (
    input: unknown,
    { canCommit }: SidebarItemGroupCommitOptions = {},
  ): Promise<void> => {
    const request = groupTarget.parse(input);
    await transaction(
      request.scope,
      (state) => {
        requireGroup(state, request.groupId);
        state.groups = state.groups.filter(
          (group) => group.id !== request.groupId,
        );
      },
      canCommit,
    );
  },
  moveItem: async (
    input: unknown,
    { canCommit }: SidebarItemGroupCommitOptions = {},
  ): Promise<void> => {
    const request = moveItemSchema.parse(input);
    await transaction(
      request.scope,
      (state) => {
        const moving = requireItem(
          state,
          request.itemId,
          request.groupId !== null,
        );
        const target =
          request.groupId === null
            ? undefined
            : requireGroup(state, request.groupId);
        // Membership-only menu moves join the existing block instead of making
        // an earlier incoming row the destination's new manual-order anchor.
        const appendToTarget =
          state.sortMode === 'manual' &&
          request.before === undefined &&
          request.after === undefined &&
          target !== undefined &&
          !target.memberIds.includes(request.itemId);
        // Validate anchors against the old blocks, before removing membership.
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
        state.groups = normalizeSidebarItemGroups(
          state.groups,
          state.inventory,
        );
        if (state.sortMode === 'manual')
          state.order = normalizeGroupedOrder(state.order, state.groups, {
            stackUnits: state.units,
          });
      },
      canCommit,
    );
  },
  moveGroup: async (
    input: unknown,
    { canCommit }: SidebarItemGroupCommitOptions = {},
  ): Promise<void> => {
    const request = moveGroupSchema.parse(input);
    await transaction(
      request.scope,
      (state) => {
        const group = requireGroup(state, request.groupId);
        const moving = state.units
          .filter((unit) => group.memberIds.includes(unit[0] ?? ''))
          .flat();
        if (moving.length === 0) {
          moveEmptyGroup(state, group, request.before, request.after);
          return;
        }
        moveBlock(state, moving, request.before, request.after);
        if (state.sortMode === 'manual')
          state.order = normalizeGroupedOrder(state.order, state.groups, {
            stackUnits: state.units,
          });
      },
      canCommit,
    );
  },
};

/** Install before host writers run; observers never own registry persistence. */
export function initializeSidebarItemGroups(): void {
  const reconcilers = createSidebarGroupRegistryReconcilers<
    WorktreeData,
    CoworkWorkEntryData
  >({
    readEnvelope: (workspaceId) => readSidebarItemGroupsEnvelope(workspaceId),
    write: (workspaceId, groups, inventory) =>
      writeSidebarItemGroups(workspaceId, groups, inventory),
    readPreference: async () =>
      (await readPreferencesFile()).groupChildBranchesWithBase,
    readSortMode: async (workspaceId) => {
      const config = await readWorkspaceConfigDetailed(workspaceId);
      return config.authority === 'ok' &&
        config.config.itemSortMode === 'last-updated'
        ? 'last-updated'
        : 'manual';
    },
    requireAppliedInventory: (workspaceId) =>
      requireAppliedWorktreeInventory(workspaceId),
    readWorkEntries: (workspaceId) => readWorkEntriesFileStrict(workspaceId),
    parseGroupId: (value) => {
      groupId.parse(value);
    },
    orderGroups: (state) => navOrderedGroups(state),
    stackUnits: (rows, groupChildBranchesWithBase) =>
      sidebarGroupStackUnits(rows, groupChildBranchesWithBase),
  });
  setWorktreeRegistryReconciler(reconcilers.worktrees);
  setWorkEntryRegistryReconciler(reconcilers.workEntries);
}

/** Worktree rows a snapshot already read; without them the Work Entry registry is read. */
export interface SidebarItemGroupProjectionRows {
  worktrees: readonly WorktreeData[];
  groupChildBranchesWithBase: boolean;
}

/**
 * Snapshot projection: no workspace mutation queue, registry lock or repair
 * write. Registry writers keep reconciling the sidecar. An unsupported or
 * unreadable sidecar must never hide its workspace.
 */
export async function projectSidebarItemGroups(
  scope: SidebarItemGroupScope,
  rows?: SidebarItemGroupProjectionRows,
): Promise<SidebarItemGroup[] | undefined> {
  try {
    const parsed: SidebarItemGroupScope = scopeSchema.parse(scope);
    let workspaceId = 'app-advisor';
    if (parsed.appAdvisor !== true) {
      assertWritableScope(parsed.workspaceLocalId);
      workspaceId = resolveCoworkWorkspaceId(parsed.workspaceLocalId);
      assertWritableScope(workspaceId);
    }
    const inventory = rows
      ? sidebarGroupInventory(
          sidebarGroupRegistryItems(rows.worktrees),
          sidebarGroupStackUnits(
            rows.worktrees,
            rows.groupChildBranchesWithBase,
          ).flatMap((unit) => unit.slice(1)),
          workspaceId === 'app-advisor' ? undefined : workspaceId,
        )
      : sidebarGroupInventory(
          (await readWorkEntriesFileStrict(workspaceId)).entries,
        );
    return await readSidebarItemGroups(workspaceId, inventory, {
      readOnly: true,
    });
  } catch {
    logMainProcessWarn('sidebar_item_groups_projection_unavailable');
    return undefined;
  }
}
