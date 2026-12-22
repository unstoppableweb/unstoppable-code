import {
  reorderWorktreeGroupMembership,
  WorktreeUpdateRefusedError,
} from '../lib/worktree-update';
import { serializeWorkspaceMutation } from '../lib/chat-project-operation-queue';
import {
  readGroupChildBranchesWithBaseReadOnly,
  readPreferencesFile,
} from '../lib/preferences-store';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  CoreSidebarGroupAssignResultSchema,
  CoreSidebarGroupCreateResultSchema,
} from '@canopy/protocol/canopy-core';
import {
  routeSidebarGroupWrite,
  type DaemonSidebarGroupOperation,
  type DaemonWorktreeSettingsCall,
} from '../lib/daemon-worktree-settings-route';
import {
  orderedSidebarItemGroups,
  sidebarItemGroupIds,
} from '@canopy/desktop-shared/lib/sidebar-item-group-actions';
import { z } from 'zod';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  SIDEBAR_ITEM_GROUP_COLORS,
  normalizeSidebarItemGroupName,
  type SidebarItemGroup,
  type SidebarItemGroupScope,
} from '@canopy/protocol/sidebar';
import type {
  CoworkWorkEntryData,
  WorktreeData,
} from '@canopy/desktop-shared/types';
import {
  MAX_SIDEBAR_GROUPS_FILE_BYTES,
  SidebarItemGroupsFileTooLargeError,
  readSidebarItemGroups,
  readSidebarItemGroupsViews,
  readSidebarItemGroupsEnvelope,
  writeSidebarItemGroups,
  sidebarGroupInventory,
  sidebarGroupStackUnits,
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
import { SIDEBAR_GROUP_LIST_DEADLINE } from '../canopy-runtime/daemon-sidebar-group-route';
import { markIpcOperationPayload } from '@canopy/desktop-shared/ipc/operation-failure';
import { getWorkspaceWorkEntriesFilePath } from '../lib/paths';
import {
  getW5IdentityStore,
  runW5ReadView,
} from '../lib/w5-commit-log-file-store';
import { streamWorkEntriesForSidebarGroups } from '@canopy/core-runtime/node/work-entries';
import {
  createSidebarGroupRegistryReconcilers,
  orderedRows,
  requireAppliedWorktreeInventory as requireAppliedW5WorktreeInventory,
  sidebarGroupItemId,
  sidebarGroupPinnedIds,
  sidebarGroupRegistryItems,
  type SidebarGroupWorkEntryRow,
} from '@canopy/core-runtime/node/sidebar-groups/registry-reconcile';
import {
  SidebarItemGroupRefusalError,
  createSidebarGroupTransaction,
  decideSidebarGroupWorktrees,
  requireGroup,
  SIDEBAR_GROUP_DECISIONS,
  type SidebarGroupRegistryState,
} from '@canopy/core-runtime/node/sidebar-groups/operations';
import {
  assertSidebarChangeAuthorized,
  type ChatPairingCheck,
} from './chat-dispatch-authorization';

export {
  SidebarItemGroupRefusalError,
  type SidebarItemGroupRefusalCode,
} from '@canopy/core-runtime/node/sidebar-groups/operations';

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

type SidebarGroupItemRow = WorktreeData | CoworkWorkEntryData;
type RegistryState = SidebarGroupRegistryState<SidebarGroupItemRow>;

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
 * Pure list snapshot read: does not wait behind `serializeWorkspaceMutation`,
 * take a registry write lock, reconcile the sidecar, or quarantine corrupt
 * files. Wraps W5 reads in `runW5ReadView` so permitted outage fallbacks can
 * use disk projection while preserving explicit authority refusals, and streams
 * Work Entry registries chunk-by-chunk without buffering summaries (CAN-9905).
 */
export interface SidebarItemGroupListOptions {
  readonly signal?: AbortSignal;
  /**
   * A paired remote window's read: after a failed startup W5 handoff it
   * refuses instead of reading the files directly (CAN-8398, CAN-9905).
   */
  readonly paired?: boolean;
}

async function readGroupListSnapshot(
  scope: SidebarItemGroupScope,
  options?: SidebarItemGroupListOptions,
): Promise<SidebarItemGroup[]> {
  const signal = options?.signal;
  signal?.throwIfAborted();
  let workspaceId: string;
  let workEntries: boolean;
  let items: readonly (WorktreeData | SidebarGroupWorkEntryRow)[];
  let units: string[][];
  if (scope.appAdvisor === true) {
    workspaceId = 'app-advisor';
    workEntries = true;
    const entries = await streamWorkEntriesForSidebarGroups(
      getWorkspaceWorkEntriesFilePath(workspaceId),
      signal,
    );
    signal?.throwIfAborted();
    items = entries;
    units = entries.map((entry) => [entry.id]);
  } else {
    validateId(scope.workspaceLocalId, 'workspace id');
    assertWritableScope(scope.workspaceLocalId);
    workspaceId = resolveCoworkWorkspaceId(scope.workspaceLocalId);
    assertWritableScope(workspaceId);
    const captureTimeoutMs = Math.max(
      1,
      Math.min(500, Math.floor(SIDEBAR_GROUP_LIST_DEADLINE.ms / 2)),
    );
    const w5 = await runW5ReadView(
      {
        files: [
          { kind: 'manifest', workspaceId },
          { kind: 'worktrees', workspaceId },
        ],
        discoverWorkspaces: false,
      },
      async (view) => {
        signal?.throwIfAborted();
        if (
          options?.paired === true &&
          view.status === 'uncaptured' &&
          view.reason === 'handoff-degraded'
        ) {
          throw new WorktreeUpdateRefusedError(
            'worktrees-unavailable',
            'Worktree registry is unavailable',
          );
        }
        const detailed = await readWorkspaceConfigDetailed(workspaceId);
        signal?.throwIfAborted();
        if (detailed.authority !== 'ok')
          throw new Error('Sidebar group project is unavailable');
        if (detailed.config.type === 'cowork') {
          return { workEntries: true as const };
        }
        const worktreesRead = await readWorkspaceWorktreesUnlocked(workspaceId);
        signal?.throwIfAborted();
        return { workEntries: false as const, worktreesRead };
      },
      {
        ...(signal ? { signal } : {}),
        skipWriterWait: true,
        captureTimeoutMs,
      },
    );
    signal?.throwIfAborted();
    workEntries = w5.workEntries;
    if (w5.workEntries) {
      const entries = await streamWorkEntriesForSidebarGroups(
        getWorkspaceWorkEntriesFilePath(workspaceId),
        signal,
      );
      signal?.throwIfAborted();
      items = entries;
      units = entries.map((entry) => [entry.id]);
    } else {
      const { worktreesRead } = w5;
      if (
        worktreesRead.authority === 'unreadable' ||
        worktreesRead.authority === 'partial'
      ) {
        throw new WorktreeUpdateRefusedError(
          'worktrees-unavailable',
          'Worktree registry is unavailable',
        );
      }
      const groupChildBranchesWithBase =
        await readGroupChildBranchesWithBaseReadOnly(signal);
      signal?.throwIfAborted();
      // Match sidebar visibility without taking a write lock or persisting cleanup.
      const worktrees = worktreesRead.worktrees.filter(
        (item) =>
          !isWorkspaceWorktreeRecentlyRemoved(
            workspaceId,
            item.uuid,
            item.createdAt,
          ),
      );
      items = worktrees;
      units = sidebarGroupStackUnits(worktrees, groupChildBranchesWithBase);
    }
  }
  const inventory = sidebarGroupInventory(
    sidebarGroupRegistryItems(items),
    units.flatMap((unit) => unit.slice(1)),
    workEntries ? undefined : workspaceId,
  );
  const views = await readSidebarItemGroupsViews(workspaceId, inventory, {
    readOnly: true,
    maxBytes: MAX_SIDEBAR_GROUPS_FILE_BYTES,
    ...(signal ? { signal } : {}),
  });
  signal?.throwIfAborted();
  return navOrderedGroups({
    groups: views.groups,
    order: items.map(sidebarGroupItemId),
    pinnedIds: sidebarGroupPinnedIds(items),
  });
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
    const [worktreesRead, groupChildBranchesWithBase] = await Promise.all([
      readWorkspaceWorktreesUnlocked(resolved.workspaceId),
      readGroupChildBranchesWithBaseReadOnly(),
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
    units = sidebarGroupStackUnits(worktrees, groupChildBranchesWithBase);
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
  state.groups = navOrderedGroups({
    ...state,
    pinnedIds: sidebarGroupPinnedIds(items),
  });
  return operation(state);
}

async function transaction<T>(
  scope: SidebarItemGroupScope,
  operation: (state: RegistryState) => T | Promise<T>,
  canCommit?: ChatPairingCheck,
  collapse = false,
): Promise<T> {
  return serializeWorkspaceMutation(() =>
    registryTransaction(scope, operation, canCommit, collapse),
  );
}

function requireAppliedWorktreeInventory(workspaceId: string): Promise<void> {
  return requireAppliedW5WorktreeInventory(getW5IdentityStore(), workspaceId);
}

async function registryTransaction<T>(
  scope: SidebarItemGroupScope,
  operation: (state: RegistryState) => T | Promise<T>,
  canCommit: ChatPairingCheck | undefined,
  collapse: boolean,
): Promise<T> {
  const resolved = await resolveScope(scope);
  // Recheck the residual under the queue. An unreadable or migrated scope
  // at route selection cannot later turn into a local code-project write.
  if (
    !resolved.workEntries &&
    !canCommit &&
    !collapse &&
    !isBotProjectId(resolved.workspaceId)
  )
    throw new Error('Sidebar group project is unavailable');
  const assertPaired = (): void => assertSidebarChangeAuthorized(canCommit);
  const transaction = createSidebarGroupTransaction(resolved, operation, {
    orderGroups: navOrderedGroups,
    assertPaired,
    paired: Boolean(canCommit),
    write: writeSidebarItemGroups,
  });
  if (resolved.workEntries) {
    await updateWorkEntryRegistry(
      resolved.workspaceId,
      async (entries) => {
        const order = await transaction.apply(
          entries,
          entries.map((entry) => [entry.id]),
        );
        return orderedRows(entries, order, (entry) => entry.id);
      },
      {
        afterWrite: transaction.afterWrite,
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
        // The group file is this edit's first write, and the worktree list
        // is written only after it: the pairing is checked again once the
        // file is staged, just before it is installed, so a session that
        // loses it meanwhile changes neither file.
        return decideSidebarGroupWorktrees(
          transaction,
          worktrees,
          preferences.groupChildBranchesWithBase,
          sidebarGroupStackUnits,
          { beforeInstall: assertPaired },
        );
      },
    });
  }
  return transaction.result();
}

/** The same group objects, sorted into left-nav order. */
function navOrderedGroups(
  state: Pick<RegistryState, 'groups' | 'order'> & {
    items?: readonly SidebarGroupItemRow[];
    pinnedIds?: ReadonlySet<string>;
  },
): SidebarItemGroup[] {
  const pinnedIds =
    state.pinnedIds ??
    (state.items ? sidebarGroupPinnedIds(state.items) : undefined);
  const navOrder = orderedSidebarItemGroups(
    state.groups,
    state.order,
    pinnedIds,
  ).map((group) => group.id);
  return [...state.groups].sort(
    (left, right) => navOrder.indexOf(left.id) - navOrder.indexOf(right.id),
  );
}

// Pipeline, automation and tool callers enter here without window IPC.
// Preserve the refusal codes their best-effort steps use (D12).
async function routeServiceWrite(
  scope: SidebarItemGroupScope,
  canCommit: ChatPairingCheck | undefined,
  operation: DaemonSidebarGroupOperation,
  prepare: (scope: { workspaceId: string }) => DaemonWorktreeSettingsCall,
): Promise<{ readonly result: unknown } | null> {
  if (canCommit || scope.appAdvisor === true) return null;
  const workspaceId = scope.workspaceLocalId;
  try {
    return await routeSidebarGroupWrite(
      operation,
      workspaceId,
      () => isDaemonSidebarGroupProject(workspaceId),
      prepare({ workspaceId }),
    );
  } catch (error) {
    if (error instanceof CanopyOperationError) {
      switch (error.payload.code) {
        case 'core.sidebar.groupLimitReached':
          throw new SidebarItemGroupRefusalError(
            'group_limit_reached',
            error.message,
          );
        case 'core.sidebar.itemNotGroupable':
          throw new SidebarItemGroupRefusalError(
            'item_not_groupable',
            error.message,
          );
        case 'core.sidebar.groupNotFound':
          throw new SidebarItemGroupRefusalError(
            'group_not_found',
            error.message,
          );
      }
    }
    throw error;
  }
}

export const sidebarItemGroupsService = {
  describe: async (
    scope: SidebarItemGroupScope,
  ): Promise<Array<SidebarItemGroup & { order: number }>> =>
    readSnapshot(scopeSchema.parse(scope), (state) =>
      orderedSidebarItemGroups(
        state.groups,
        state.order,
        sidebarGroupPinnedIds(state.items),
      ),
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
  list: async (
    scope: SidebarItemGroupScope,
    options?: SidebarItemGroupListOptions,
  ): Promise<SidebarItemGroup[]> => {
    try {
      return await readGroupListSnapshot(scopeSchema.parse(scope), options);
    } catch (error) {
      // The same typed refusal the daemon route reconstructs (CAN-9905).
      if (error instanceof SidebarItemGroupsFileTooLargeError)
        throw markIpcOperationPayload(error, {
          kind: 'resource_exhausted',
          code: 'core.sidebar.workspaceUnavailable',
          message: error.message,
          details: { reason: 'fileTooLarge', maxBytes: error.maxBytes },
          retry: { kind: 'never' },
        });
      throw error;
    }
  },
  create: async (
    input: unknown,
    { canCommit }: SidebarItemGroupCommitOptions = {},
  ): Promise<SidebarItemGroup> => {
    const request = createSchema.parse(input);
    const sent = await routeServiceWrite(
      request.scope,
      canCommit,
      'core.sidebar.group.create',
      (scope): DaemonWorktreeSettingsCall =>
        (client, call) =>
          client.instruction(
            'core.sidebar.group.create',
            { ...request, scope },
            call,
          ),
    );
    if (sent)
      return CoreSidebarGroupCreateResultSchema.parse(sent.result).group;
    return transaction(
      request.scope,
      (state) => SIDEBAR_GROUP_DECISIONS.create(state, request),
      canCommit,
    );
  },
  update: async (
    input: unknown,
    { canCommit }: SidebarItemGroupCommitOptions = {},
  ): Promise<void> => {
    const request = updateSchema.parse(input);
    const sent =
      request.collapsed === undefined &&
      (await routeServiceWrite(
        request.scope,
        canCommit,
        'core.sidebar.group.update',
        (scope): DaemonWorktreeSettingsCall =>
          (client, call) =>
            client.instruction(
              'core.sidebar.group.update',
              { ...request, scope },
              call,
            ),
      ));
    if (sent) return;
    await transaction(
      request.scope,
      (state) => SIDEBAR_GROUP_DECISIONS.update(state, request),
      canCommit,
      request.collapsed !== undefined,
    );
  },
  assignItemToNamedGroup: async (
    input: unknown,
  ): Promise<{ group: SidebarItemGroup; created: boolean }> => {
    const request = assignNamedGroupSchema.parse(input);
    const sent = await routeServiceWrite(
      request.scope,
      undefined,
      'core.sidebar.group.assign',
      (scope): DaemonWorktreeSettingsCall =>
        (client, call) =>
          client.instruction(
            'core.sidebar.group.assign',
            { ...request, scope },
            call,
          ),
    );
    if (sent) return CoreSidebarGroupAssignResultSchema.parse(sent.result);
    const name = normalizeSidebarItemGroupName(request.name);
    if (!name) throw new Error('Sidebar item group name is required');
    return transaction(request.scope, (state) =>
      SIDEBAR_GROUP_DECISIONS.assign(state, { ...request, name }),
    );
  },
  ungroup: async (
    input: unknown,
    { canCommit }: SidebarItemGroupCommitOptions = {},
  ): Promise<void> => {
    const request = groupTarget.parse(input);
    const sent = await routeServiceWrite(
      request.scope,
      canCommit,
      'core.sidebar.group.ungroup',
      (scope): DaemonWorktreeSettingsCall =>
        (client, call) =>
          client.instruction(
            'core.sidebar.group.ungroup',
            { ...request, scope },
            call,
          ),
    );
    if (sent) return;
    await transaction(
      request.scope,
      (state) => SIDEBAR_GROUP_DECISIONS.ungroup(state, request),
      canCommit,
    );
  },
  moveItem: async (
    input: unknown,
    { canCommit }: SidebarItemGroupCommitOptions = {},
  ): Promise<void> => {
    const request = moveItemSchema.parse(input);
    const sent = await routeServiceWrite(
      request.scope,
      canCommit,
      'core.sidebar.group.item.move',
      (scope): DaemonWorktreeSettingsCall =>
        (client, call) =>
          client.instruction(
            'core.sidebar.group.item.move',
            { ...request, scope },
            call,
          ),
    );
    if (sent) return;
    await transaction(
      request.scope,
      (state) => SIDEBAR_GROUP_DECISIONS.moveItem(state, request),
      canCommit,
    );
  },
  moveGroup: async (
    input: unknown,
    { canCommit }: SidebarItemGroupCommitOptions = {},
  ): Promise<void> => {
    const request = moveGroupSchema.parse(input);
    const sent = await routeServiceWrite(
      request.scope,
      canCommit,
      'core.sidebar.group.move',
      (scope): DaemonWorktreeSettingsCall =>
        (client, call) =>
          client.instruction(
            'core.sidebar.group.move',
            { ...request, scope },
            call,
          ),
    );
    if (sent) return;
    await transaction(
      request.scope,
      (state) => SIDEBAR_GROUP_DECISIONS.moveGroup(state, request),
      canCommit,
    );
  },
};

/**
 * Whether a local window's group write for `workspaceId` may go to core-daemon
 * (CAN-9912 B-1): a code project only. Cowork, Bot and migrated Cowork ids
 * keep their writes in process.
 */
export async function isDaemonSidebarGroupProject(
  workspaceId: string,
): Promise<boolean> {
  if (
    isBotProjectId(workspaceId) ||
    resolveCoworkWorkspaceId(workspaceId) !== workspaceId
  )
    return false;
  const detailed = await readWorkspaceConfigDetailed(workspaceId);
  return detailed.authority === 'ok' && detailed.config.type !== 'cowork';
}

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
