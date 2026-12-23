import { create } from 'zustand';
import {
  createSidebarPlacementStore,
  createSidebarPlacementWriteQueue,
  projectSidebarPlacementOrders,
  moveSidebarItemMembership,
  type SidebarPlacementSnapshot,
  type SidebarPlacementState,
  type SidebarPlacementStore,
} from '@canopy/app-state';
import {
  isSidebarItemGroupRetained,
  normalizeSidebarItemGroups,
  nextSidebarItemGroupColor,
  resolveSidebarItemGroupCollapsed,
  resolveSidebarItemGroupLabel,
  type SidebarItemGroup,
  type SidebarItemGroupScope,
  type SidebarItemGroupCreateRequest,
  type SidebarItemGroupUpdateRequest,
  type SidebarItemGroupMoveItemRequest,
  type SidebarItemGroupMoveRequest,
} from '@canopy/protocol/sidebar';
import type { SessionViewModel } from '@canopy/app-core';
import type { SidebarItem } from '@canopy/desktop-shared/types';
import type {
  SidebarItemGroupPendingPlacement,
  SidebarItemGroupView,
} from '@canopy/ui-app/sidebar';
import { useWorkspaceContextStore } from './workspaceContextStore';
import { useProjectsStore } from './projectsStore';
import { useBranchGroupingPreferenceStore } from './branchGroupingPreferenceStore';
import { sidebarGroupStackUnits } from '@canopy/desktop-shared/lib/worktree-grouping';
import {
  getWorkEntrySnapshotRevision,
  useStandaloneChatStore,
} from './standaloneChatStore';

export function sidebarItemGroupScopeKey(scope: SidebarItemGroupScope): string {
  return scope.appAdvisor
    ? 'app-advisor'
    : `workspace:${scope.workspaceLocalId}`;
}

interface SidebarItemGroupsState {
  byScope: Record<string, SidebarItemGroupView[]>;
  orderByScope: Record<string, readonly string[]>;
  errors: Record<string, string | undefined>;
  confirmCreatedItem: (
    scope: SidebarItemGroupScope,
    destinationGroupId: string | null,
    itemId: string,
  ) => void;
  hydrate: (scope: SidebarItemGroupScope) => Promise<void>;
  create: (request: SidebarItemGroupCreateRequest) => Promise<SidebarItemGroup>;
  update: (request: SidebarItemGroupUpdateRequest) => Promise<void>;
  ungroup: (request: {
    scope: SidebarItemGroupScope;
    groupId: string;
  }) => Promise<void>;
  moveItem: (
    request: SidebarItemGroupMoveItemRequest,
    membershipOnly?: boolean,
  ) => Promise<void>;
  moveGroup: (request: SidebarItemGroupMoveRequest) => Promise<void>;
}

// Created on first write so importing this store has no load-time dependency
// on @canopy/app-state.
let scopeWrites: ReturnType<typeof createSidebarPlacementWriteQueue> | null =
  null;
let writeContext = 0;
function saveInScope<T>(
  scope: SidebarItemGroupScope,
  operation: () => Promise<T>,
): Promise<T> {
  const context = writeContext;
  scopeWrites ??= createSidebarPlacementWriteQueue();
  return scopeWrites(`${context}:${sidebarItemGroupScopeKey(scope)}`, () => {
    if (context !== writeContext)
      return Promise.reject(new Error('Sidebar context changed'));
    return operation();
  });
}

/*
 * App Advisor's list (the Orchestrator nav) still holds its groups here, with
 * the rows it moves into a group retained at their old slot until its work
 * entries reload: its nav does not read a placement order yet. Every project
 * scope, code and Cowork, goes through a placement store below instead.
 */
let advisorGeneration = 0;
let advisorQueue: Promise<unknown> | undefined;
const ADVISOR_KEY = 'app-advisor';
const ADVISOR_SCOPE: SidebarItemGroupScope = { appAdvisor: true };

/**
 * Every move into a group, in order. A later move can be anchored on the
 * slot an earlier one made, so the nav replays them all; once its order
 * includes a row, its entries no longer move it.
 */
interface PlacementRequest {
  groupId: string;
  placement: SidebarItemGroupPendingPlacement;
}
let advisorPlacementRequests: PlacementRequest[] = [];
/** Bounds a long session; dropped entries have long been overtaken. */
const PLACEMENT_REQUEST_LIMIT = 100;

function placementRequestsFor(
  groupId: string,
): SidebarItemGroupPendingPlacement[] {
  return advisorPlacementRequests
    .filter((request) => request.groupId === groupId)
    .map((request) => request.placement);
}

function confirmMembership(
  groups: readonly SidebarItemGroup[],
  destinationGroupId: string | null,
  itemId: string,
): SidebarItemGroup[] {
  // A missing destination must not remove membership from a known group.
  if (
    destinationGroupId !== null &&
    !groups.some((group) => group.id === destinationGroupId)
  )
    return [...groups];
  return groups
    .map((group) => {
      const memberIds =
        group.id === destinationGroupId
          ? [...group.memberIds.filter((id) => id !== itemId), itemId]
          : group.memberIds.filter((id) => id !== itemId);
      const next = { ...group, memberIds };
      return {
        ...next,
        collapsed: resolveSidebarItemGroupCollapsed(
          next,
          group.memberIds.length,
        ),
      };
    })
    .filter(isSidebarItemGroupRetained);
}

function errorMessage(error: unknown): string {
  return error instanceof Error
    ? error.message
    : 'Sidebar item groups are unavailable';
}

async function readAdvisorGroups(): Promise<void> {
  const generation = ++advisorGeneration;
  const groups = await window.api.sidebarItemGroups.list(ADVISOR_SCOPE);
  if (generation !== advisorGeneration) return;
  // Drops requests for rows that are no longer members of their group.
  advisorPlacementRequests = advisorPlacementRequests.filter((request) =>
    groups
      .find((group) => group.id === request.groupId)
      ?.memberIds.includes(request.placement.itemId),
  );
  useSidebarItemGroupsStore.setState((state) => ({
    byScope: { ...state.byScope, [ADVISOR_KEY]: groups },
  }));
}

async function mutateAdvisor<T>(
  optimistic: (groups: SidebarItemGroup[]) => SidebarItemGroup[],
  operation: () => Promise<T>,
  confirmed?: (groups: SidebarItemGroup[], result: T) => SidebarItemGroup[],
): Promise<T> {
  const run = async (): Promise<T> => {
    const store = useSidebarItemGroupsStore;
    if (store.getState().byScope[ADVISOR_KEY] === undefined)
      await readAdvisorGroups();
    advisorGeneration += 1; // A read started before this intent cannot erase optimism.
    const before = store.getState().byScope[ADVISOR_KEY] ?? [];
    const copies = before.map((group) => ({
      ...group,
      memberIds: [...group.memberIds],
    }));
    store.setState((state) => ({
      byScope: {
        ...state.byScope,
        [ADVISOR_KEY]: optimistic(copies).map((group) => {
          const previous = before.find((item) => item.id === group.id);
          const membershipChanged =
            previous &&
            (previous.memberIds.length !== group.memberIds.length ||
              previous.memberIds.some(
                (id, index) => id !== group.memberIds[index],
              ));
          const next = {
            ...group,
            collapsed: previous
              ? resolveSidebarItemGroupCollapsed(
                  group,
                  previous.memberIds.length,
                )
              : group.collapsed,
          };
          return membershipChanged
            ? {
                ...next,
                retainedMemberIds:
                  previous.retainedMemberIds ?? previous.memberIds,
              }
            : next;
        }),
      },
      errors: { ...state.errors, [ADVISOR_KEY]: undefined },
    }));
    let result: T;
    try {
      result = await saveInScope(ADVISOR_SCOPE, operation);
    } catch (error) {
      advisorGeneration += 1;
      store.setState((state) => ({
        byScope: { ...state.byScope, [ADVISOR_KEY]: before },
        errors: { ...state.errors, [ADVISOR_KEY]: errorMessage(error) },
      }));
      // An order-first write may be durable even when membership failed.
      await Promise.allSettled([
        readAdvisorGroups(),
        useStandaloneChatStore.getState().refreshWorkEntries(ADVISOR_KEY),
      ]);
      throw error;
    }
    if (confirmed)
      store.setState((state) => ({
        byScope: {
          ...state.byScope,
          [ADVISOR_KEY]: confirmed(state.byScope[ADVISOR_KEY] ?? [], result),
        },
      }));
    // The command committed; a failed refresh must not report a failed move.
    const refreshed = await Promise.allSettled([
      useStandaloneChatStore.getState().refreshWorkEntries(ADVISOR_KEY),
      readAdvisorGroups(),
    ]);
    const failure = refreshed.find((item) => item.status === 'rejected');
    if (failure?.status === 'rejected')
      store.setState((state) => ({
        errors: {
          ...state.errors,
          [ADVISOR_KEY]: errorMessage(failure.reason),
        },
      }));
    return result;
  };
  const next = (advisorQueue ?? Promise.resolve())
    .catch(() => undefined)
    .then(run);
  advisorQueue = next;
  try {
    return await next;
  } finally {
    if (advisorQueue === next) advisorQueue = undefined;
  }
}

function isCoworkScope(scope: SidebarItemGroupScope): boolean {
  if (scope.appAdvisor) return false;
  const project = useProjectsStore
    .getState()
    .projects.find((candidate) => candidate.id === scope.workspaceLocalId);
  if (project) return project.type === 'cowork';
  const entries = useStandaloneChatStore.getState();
  return (
    entries.activeChatProjectId === scope.workspaceLocalId ||
    entries.sidebarEntriesByProject?.[scope.workspaceLocalId] !== undefined
  );
}

/** Each scope's group edits, optimistic until the writer answers. */
const groupEdits = {
  create:
    (
      request: SidebarItemGroupCreateRequest,
    ): ((groups: SidebarItemGroup[]) => SidebarItemGroup[]) =>
    (groups) => {
      for (const group of groups)
        group.memberIds = group.memberIds.filter((id) => id !== request.itemId);
      const remainingGroups = groups.filter(isSidebarItemGroupRetained);
      const color = request.color ?? nextSidebarItemGroupColor(remainingGroups);
      const label = resolveSidebarItemGroupLabel({
        name: request.name,
        labelHidden: request.labelHidden,
        others: remainingGroups,
      });
      return [
        ...remainingGroups,
        {
          id: 'grp-pending',
          name: label.name,
          color,
          ...(label.labelHidden ? { labelHidden: true } : {}),
          collapsed: false,
          memberIds: [request.itemId],
        },
      ];
    },
  created: (
    groups: SidebarItemGroup[],
    created: SidebarItemGroup,
  ): SidebarItemGroup[] =>
    groups.map((group) =>
      group.id === 'grp-pending'
        ? { ...created, memberIds: [...created.memberIds] }
        : group,
    ),
  update:
    (
      request: SidebarItemGroupUpdateRequest,
    ): ((groups: SidebarItemGroup[]) => SidebarItemGroup[]) =>
    (groups) => {
      const group = groups.find(
        (candidate) => candidate.id === request.groupId,
      );
      if (group) {
        // An empty group owns its editor until the host confirms removal.
        if (request.keepWhenEmpty === false && group.memberIds.length === 0)
          return groups;
        if (
          request.name !== undefined ||
          request.labelHidden !== undefined ||
          request.color !== undefined
        ) {
          const label = resolveSidebarItemGroupLabel({
            name: request.name,
            labelHidden: request.labelHidden,
            previous: group,
            others: groups.filter((candidate) => candidate.id !== group.id),
          });
          group.name = label.name;
          group.color = request.color ?? group.color;
          if (label.labelHidden) group.labelHidden = true;
          else delete group.labelHidden;
        }
        if (request.collapsed !== undefined)
          group.collapsed = request.collapsed;
        if (request.keepWhenEmpty === true) group.keepWhenEmpty = true;
        else if (request.keepWhenEmpty === false) delete group.keepWhenEmpty;
      }
      // Anchors are live rows too; dropping one would move an empty group.
      return normalizeSidebarItemGroups(groups, {
        liveItemIds: groups.flatMap((candidate) => [
          ...candidate.memberIds,
          ...(candidate.emptyAnchorId ? [candidate.emptyAnchorId] : []),
        ]),
      });
    },
  updated: (
    request: SidebarItemGroupUpdateRequest,
  ): ((groups: SidebarItemGroup[]) => SidebarItemGroup[]) | undefined =>
    request.keepWhenEmpty === false
      ? (groups) =>
          groups.filter(
            (group) =>
              group.id !== request.groupId || group.memberIds.length > 0,
          )
      : undefined,
};

export const useSidebarItemGroupsStore = create<SidebarItemGroupsState>(
  (set) => ({
    byScope: {},
    orderByScope: {},
    errors: {},
    // Called only after the host's grouped creation acknowledgement, before
    // publishing the new renderer row.
    confirmCreatedItem: (scope, destinationGroupId, itemId): void => {
      if (scope.appAdvisor) {
        set((state) => ({
          byScope: {
            ...state.byScope,
            [ADVISOR_KEY]: confirmMembership(
              state.byScope[ADVISOR_KEY] ?? [],
              destinationGroupId,
              itemId,
            ),
          },
        }));
        return;
      }
      // A created row arrives already ordered: only its membership is news.
      void placementFor(scope)
        .then((placement) =>
          placement?.changeGroups(
            (groups) => confirmMembership(groups, destinationGroupId, itemId),
            () => Promise.resolve(),
          ),
        )
        .catch(() => undefined);
    },
    hydrate: async (scope): Promise<void> => {
      if (scope.appAdvisor) {
        // Main broadcasts a change as soon as a local write commits, before
        // the canonical row order reloads. Each advisor mutation ends with its
        // own read, so wait for the queue and read afterwards.
        for (let pending = advisorQueue; pending; ) {
          await pending.catch(() => undefined);
          pending = advisorQueue === pending ? undefined : advisorQueue;
        }
        await readAdvisorGroups();
        return;
      }
      await readScopeGroups(scope);
    },
    create: (request): Promise<SidebarItemGroup> =>
      request.scope.appAdvisor
        ? mutateAdvisor(
            groupEdits.create(request),
            () => window.api.sidebarItemGroups.create(request),
            groupEdits.created,
          )
        : withPlacement(request.scope, (placement) =>
            placement.changeGroups(
              groupEdits.create(request),
              () =>
                saveInScope(request.scope, () =>
                  window.api.sidebarItemGroups.create(request),
                ),
              groupEdits.created,
            ),
          ),
    update: (request): Promise<void> =>
      request.scope.appAdvisor
        ? mutateAdvisor(
            groupEdits.update(request),
            () => window.api.sidebarItemGroups.update(request),
            groupEdits.updated(request),
          )
        : withPlacement(request.scope, (placement) =>
            placement.changeGroups(
              groupEdits.update(request),
              () =>
                saveInScope(request.scope, () =>
                  window.api.sidebarItemGroups.update(request),
                ),
              groupEdits.updated(request),
            ),
          ),
    ungroup: (request): Promise<void> => {
      const optimistic = (groups: SidebarItemGroup[]): SidebarItemGroup[] =>
        groups.filter((group) => group.id !== request.groupId);
      return request.scope.appAdvisor
        ? mutateAdvisor(optimistic, () =>
            window.api.sidebarItemGroups.ungroup(request),
          )
        : withPlacement(request.scope, (placement) =>
            placement.changeGroups(optimistic, () =>
              saveInScope(request.scope, () =>
                window.api.sidebarItemGroups.ungroup(request),
              ),
            ),
          );
    },
    moveItem: (request, membershipOnly = false): Promise<void> => {
      if (!request.scope.appAdvisor)
        return withPlacement(request.scope, (placement) =>
          placement.move(request, membershipOnly),
        );
      // Main puts the row where the request says, or last without one.
      const placement: SidebarItemGroupPendingPlacement = {
        itemId: request.itemId,
        ...(request.before !== undefined
          ? { before: request.before }
          : request.after !== undefined
            ? { after: request.after }
            : {}),
      };
      return mutateAdvisor(
        (groups) => {
          const moved = moveSidebarItemMembership<SidebarItemGroupView>(
            groups,
            request.itemId,
            request.groupId,
          );
          const target = moved.find((group) => group.id === request.groupId);
          if (target && request.groupId !== null) {
            advisorPlacementRequests = [
              ...advisorPlacementRequests,
              { groupId: request.groupId, placement },
            ].slice(-PLACEMENT_REQUEST_LIMIT);
            // The pending view replays the same sequence the nav will.
            target.pendingPlacements = placementRequestsFor(request.groupId);
          }
          return moved.filter(isSidebarItemGroupRetained);
        },
        () => window.api.sidebarItemGroups.moveItem(request),
      ).catch((error: unknown) => {
        // A failed move must not leave a request main never applied.
        advisorPlacementRequests = advisorPlacementRequests.filter(
          (entry) => entry.placement !== placement,
        );
        throw error;
      });
    },
    moveGroup: (request): Promise<void> =>
      request.scope.appAdvisor
        ? mutateAdvisor(
            (groups) => groups,
            () => window.api.sidebarItemGroups.moveGroup(request),
          )
        : withPlacement(request.scope, (placement) =>
            placement.moveGroup(request),
          ),
  }),
);

/**
 * Overlays each project scope's placed groups and row order on the snapshot.
 * The placement store already shows every pending move at its slot, so the
 * snapshot's own order needs no retained anchors while it catches up.
 */
export function overlaySidebarItemGroups(
  snapshot: SessionViewModel,
  byScope: Readonly<Record<string, SidebarItemGroupView[]>>,
  orders: Readonly<Record<string, readonly string[]>> = {},
): SessionViewModel {
  snapshot = projectSidebarPlacementOrders(snapshot, orders);
  let changed = false;
  const workspaces = (snapshot.workspaces ?? []).map((workspace) => {
    const hydrated = byScope[`workspace:${workspace.localId}`];
    if (hydrated === undefined || hydrated === workspace.itemGroups)
      return workspace;
    changed = true;
    return { ...workspace, itemGroups: hydrated };
  });
  const appAdvisorItemGroups =
    byScope[ADVISOR_KEY] ?? snapshot.appAdvisorItemGroups;
  if (appAdvisorItemGroups !== snapshot.appAdvisorItemGroups) changed = true;
  return changed
    ? {
        ...snapshot,
        workspaces,
        ...(appAdvisorItemGroups === undefined ? {} : { appAdvisorItemGroups }),
      }
    : snapshot;
}

type PlacementEntries = Awaited<
  ReturnType<typeof window.api.workEntries.list>
>['entries'];
type CodeProject = Exclude<SidebarItem, { type: 'cowork' }>;

/** One placement store per project scope, code or Cowork, in this context. */
const placements = new Map<string, SidebarPlacementStore>();
const placementsStarting = new Map<string, Promise<SidebarPlacementStore>>();
/** The latest plain group read per scope, so an older one never lands last. */
const groupReads = new Map<string, number>();

function codeProjectFor(
  projects: readonly SidebarItem[],
  projectId: string,
): CodeProject | undefined {
  const project = projects.find((candidate) => candidate.id === projectId);
  return project && project.type !== 'cowork' ? project : undefined;
}

function codePlacementSnapshot(
  project: CodeProject,
  groups: readonly SidebarItemGroup[],
): SidebarPlacementSnapshot {
  // The writer's own branch stacks: a stack's rows move with its root, and
  // only roots are placed (the writer treats the rest as ineligible).
  const stackUnits = sidebarGroupStackUnits(
    project.worktrees,
    useBranchGroupingPreferenceStore.getState().enabled,
  );
  const stacked = new Set(stackUnits.flatMap((unit) => unit.slice(1)));
  return {
    order: project.worktrees.map((worktree) => worktree.uuid),
    groups,
    movableItemIds: new Set(
      project.worktrees
        .filter(
          (worktree) =>
            !worktree.pinned && !worktree.hidden && !stacked.has(worktree.uuid),
        )
        .map((worktree) => worktree.uuid),
    ),
    pinnedItemIds: new Set(
      project.worktrees
        .filter(
          (worktree) =>
            Boolean(worktree.pinned) &&
            !worktree.hidden &&
            !stacked.has(worktree.uuid),
        )
        .map((worktree) => worktree.uuid),
    ),
    stackUnits,
  };
}

/** `items` with the listed ones in `order`, each taking a listed one's slot. */
function placeInOrder<T>(
  items: readonly T[],
  idOf: (item: T) => string,
  order: readonly string[],
): readonly T[] {
  const rank = new Map(order.map((id, index) => [id, index]));
  const listed = items.filter((item) => rank.has(idOf(item)));
  const sorted = [...listed].sort(
    (left, right) => (rank.get(idOf(left)) ?? 0) - (rank.get(idOf(right)) ?? 0),
  );
  if (sorted.every((item, index) => item === listed[index])) return items;
  let next = 0;
  return items.map((item) =>
    rank.has(idOf(item)) ? (sorted[next++] ?? item) : item,
  );
}

function publishPlacement(key: string, state: SidebarPlacementState): void {
  useSidebarItemGroupsStore.setState((current) => ({
    byScope: { ...current.byScope, [key]: [...state.rendered.groups] },
    orderByScope: { ...current.orderByScope, [key]: state.rendered.order },
    errors: {
      ...current.errors,
      [key]: state.error === undefined ? undefined : errorMessage(state.error),
    },
  }));
}

let stopWatchingProjects: (() => void) | undefined;
/** Projects-store changes are unsolicited inventory for each code scope. */
function watchCodeInventory(): void {
  stopWatchingProjects ??= useProjectsStore.subscribe((state, previous) => {
    if (state.projects === previous.projects) return;
    for (const [key, placement] of Array.from(placements)) {
      if (!key.startsWith('workspace:')) continue;
      const projectId = key.slice('workspace:'.length);
      const project = codeProjectFor(state.projects, projectId);
      if (!project) continue;
      if (
        codeProjectFor(previous.projects, projectId)?.worktrees ===
        project.worktrees
      )
        continue;
      placement.updateInventory(
        codePlacementSnapshot(project, placement.getState().confirmed.groups),
      );
    }
  });
}

function createCodePlacement(
  scope: { workspaceLocalId: string },
  groups: readonly SidebarItemGroup[],
): SidebarPlacementStore | undefined {
  const projectId = scope.workspaceLocalId;
  const project = codeProjectFor(
    useProjectsStore.getState().projects,
    projectId,
  );
  if (!project) return undefined;
  const key = sidebarItemGroupScopeKey(scope);
  const controller = createSidebarPlacementStore(
    codePlacementSnapshot(project, groups),
    {
      save: (request) =>
        saveInScope(scope, () =>
          window.api.sidebarItemGroups.moveItem(request),
        ),
      saveGroupMove: (request) =>
        saveInScope(scope, () =>
          window.api.sidebarItemGroups.moveGroup(request),
        ),
      // Only after a failed or uncertain write: there is no one-project
      // worktree read, so the projects reload once and the groups are read.
      read: async (): Promise<SidebarPlacementSnapshot> => {
        await useProjectsStore
          .getState()
          .loadProjects({ silent: true, requireSuccess: true });
        const read = await window.api.sidebarItemGroups.list(scope);
        const current = codeProjectFor(
          useProjectsStore.getState().projects,
          projectId,
        );
        if (!current) throw new Error('The project is no longer listed');
        return codePlacementSnapshot(current, read);
      },
      // IPC rejection alone does not prove that an order-first write did not commit.
      classifyFailure: () => 'uncertain',
    },
  );
  let applied: SidebarPlacementSnapshot | undefined;
  controller.subscribe((state) => {
    // An acknowledged move is the projects' order now, for every reader.
    if (applied !== state.confirmed) {
      applied = state.confirmed;
      const order = state.confirmed.order;
      useProjectsStore.setState((current) => {
        let changed = false;
        const projects = current.projects.map((item) => {
          if (item.id !== projectId || item.type === 'cowork') return item;
          const worktrees = placeInOrder(
            item.worktrees,
            (worktree) => worktree.uuid,
            order,
          );
          if (worktrees === item.worktrees) return item;
          changed = true;
          return { ...item, worktrees: [...worktrees] };
        });
        return changed ? { projects } : current;
      });
    }
    // Inventory folded in by the write-back above publishes first; show the latest.
    publishPlacement(key, controller.getState());
  });
  watchCodeInventory();
  return controller;
}

function createCoworkPlacement(
  scope: { workspaceLocalId: string },
  groups: readonly SidebarItemGroup[],
): SidebarPlacementStore {
  const projectId = scope.workspaceLocalId;
  const key = sidebarItemGroupScopeKey(scope);
  const entriesForScope = (): PlacementEntries => {
    const state = useStandaloneChatStore.getState();
    return state.activeChatProjectId === projectId
      ? state.workEntries
      : (state.sidebarEntriesByProject[projectId] ?? []);
  };
  const snapshot = (
    entries: PlacementEntries,
    scopeGroups: readonly SidebarItemGroup[],
  ): SidebarPlacementSnapshot => ({
    order: entries.map((entry) => entry.id),
    groups: scopeGroups,
    movableItemIds: new Set(
      entries.filter((entry) => !entry.pinned).map((entry) => entry.id),
    ),
    pinnedItemIds: new Set(
      entries.filter((entry) => Boolean(entry.pinned)).map((entry) => entry.id),
    ),
  });
  const acceptedEntries = new WeakMap<
    SidebarPlacementSnapshot,
    PlacementEntries
  >();
  const controller = createSidebarPlacementStore(
    snapshot(entriesForScope(), groups),
    {
      save: (request) =>
        saveInScope(scope, () =>
          window.api.sidebarItemGroups.moveItem(request),
        ),
      saveGroupMove: (request) =>
        saveInScope(scope, () =>
          window.api.sidebarItemGroups.moveGroup(request),
        ),
      read: async (): Promise<SidebarPlacementSnapshot> => {
        const revision = getWorkEntrySnapshotRevision(projectId);
        const [response, read] = await Promise.all([
          window.api.workEntries.list({ projectId }),
          window.api.sidebarItemGroups.list(scope),
        ]);
        if (revision !== getWorkEntrySnapshotRevision(projectId))
          throw new Error('Sidebar entries changed during reconciliation');
        const next = snapshot(response.entries, read);
        acceptedEntries.set(next, response.entries);
        return next;
      },
      // IPC rejection alone does not prove that an order-first write did not commit.
      classifyFailure: () => 'uncertain',
    },
  );
  let applied: SidebarPlacementSnapshot | undefined;
  controller.subscribe((state) => {
    if (applied !== state.confirmed) {
      applied = state.confirmed;
      // A read's entries replace the list; an acknowledged move reorders it.
      const entries =
        acceptedEntries.get(state.confirmed) ??
        placeInOrder(
          entriesForScope(),
          (entry) => entry.id,
          state.confirmed.order,
        );
      if (entries !== entriesForScope())
        useStandaloneChatStore
          .getState()
          .applyWorkEntriesSnapshot(projectId, [...entries]);
    }
    // Inventory folded in by the write-back above publishes first; show the latest.
    publishPlacement(key, controller.getState());
  });
  return controller;
}

/** The scope's placement store, made on first use from its groups. */
function placementFor(
  scope: SidebarItemGroupScope,
): Promise<SidebarPlacementStore | undefined> {
  if (scope.appAdvisor) return Promise.resolve(undefined);
  const key = sidebarItemGroupScopeKey(scope);
  const existing = placements.get(key);
  if (existing) return Promise.resolve(existing);
  const starting = placementsStarting.get(key);
  if (starting) return starting;
  const context = writeContext;
  const make = (
    groups: readonly SidebarItemGroup[],
  ): SidebarPlacementStore | undefined => {
    if (context !== writeContext) throw new Error('Sidebar context changed');
    const controller = isCoworkScope(scope)
      ? createCoworkPlacement(scope, groups)
      : createCodePlacement(scope, groups);
    if (controller) placements.set(key, controller);
    return controller;
  };
  const known = useSidebarItemGroupsStore.getState().byScope[key];
  if (known !== undefined) return Promise.resolve(make(known));
  const start = window.api.sidebarItemGroups
    .list(scope)
    .then((groups) => {
      const made = make(groups);
      if (!made) throw new Error('Sidebar groups are unavailable here');
      return made;
    })
    .finally(() => {
      placementsStarting.delete(key);
    });
  placementsStarting.set(key, start);
  return start;
}

async function withPlacement<T>(
  scope: SidebarItemGroupScope,
  operation: (placement: SidebarPlacementStore) => Promise<T>,
): Promise<T> {
  const placement = await placementFor(scope);
  if (!placement) throw new Error('Sidebar groups are unavailable here');
  return operation(placement);
}

/**
 * A pushed change reads only the scope's groups. Rows come from their own
 * owner (the projects store, or the scope's work entries), and a placement
 * store keeps its pending moves over both.
 */
async function readScopeGroups(scope: SidebarItemGroupScope): Promise<void> {
  const key = sidebarItemGroupScopeKey(scope);
  const context = writeContext;
  const read = (groupReads.get(key) ?? 0) + 1;
  groupReads.set(key, read);
  const groups = await window.api.sidebarItemGroups.list(scope);
  if (context !== writeContext || groupReads.get(key) !== read) return;
  const placement = placements.get(key);
  if (placement) {
    placement.updateInventory({ ...placement.getState().confirmed, groups });
    return;
  }
  useSidebarItemGroupsStore.setState((state) => ({
    byScope: { ...state.byScope, [key]: groups },
  }));
}

useWorkspaceContextStore.subscribe((state, previous) => {
  if (
    state.accountEpoch === previous.accountEpoch &&
    JSON.stringify(state.state.context) ===
      JSON.stringify(previous.state.context)
  )
    return;
  writeContext += 1;
  advisorGeneration += 1;
  groupReads.clear();
  for (const controller of Array.from(placements.values()))
    controller.dispose();
  placements.clear();
  placementsStarting.clear();
  useSidebarItemGroupsStore.setState({
    orderByScope: {},
    byScope: {},
    errors: {},
  });
});

/** Unsolicited entry inventory can delete or add rows, but cannot acknowledge a move. */
export function observeCoworkSidebarEntries(
  projectId: string,
  entries: PlacementEntries,
): void {
  const controller = placements.get(
    sidebarItemGroupScopeKey({ workspaceLocalId: projectId }),
  );
  if (!controller) return;
  controller.updateInventory({
    order: entries.map((entry) => entry.id),
    groups: controller.getState().confirmed.groups,
    movableItemIds: new Set(
      entries.filter((entry) => !entry.pinned).map((entry) => entry.id),
    ),
    pinnedItemIds: new Set(
      entries.filter((entry) => Boolean(entry.pinned)).map((entry) => entry.id),
    ),
  });
}
