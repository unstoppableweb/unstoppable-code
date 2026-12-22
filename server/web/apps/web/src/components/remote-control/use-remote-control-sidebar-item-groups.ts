'use client';
import { useLayoutEffect, useRef, useState } from 'react';
import {
  createSidebarPlacementStore,
  createSidebarPlacementWriteQueue,
  projectSidebarPlacementOrders,
  moveSidebarItemMembership,
  type SidebarPlacementStore,
  type SidebarPlacementSnapshot,
  type SidebarPlacementChat,
} from '@canopy/app-state';
import type { CanopyClient } from '@canopy/app-core';
import type {
  SidebarItemGroup,
  SidebarItemGroupScope,
  SidebarItemGroupPosition,
} from '@canopy/protocol/sidebar';
import {
  isSidebarItemGroupRetained,
  readProjectedSidebarItemGroups,
  resolveSidebarItemGroupCollapsed,
  resolveSidebarItemGroupLabel,
} from '@canopy/protocol/sidebar';
import type {
  CodeSidebarItemGroupCommands,
  SidebarItemGroupDrop,
  SidebarItemGroupView,
} from '@canopy/ui-app/sidebar';
import { executeRemoteControlSidebarItemGroupCommand } from '@/lib/remote-control/sidebar-item-group-commands';
import { projectRemoteControlSidebarItemGroups } from '@/lib/remote-control/sidebar-item-group-projection';
import type { RemoteControlSessionShellState } from './remote-control-types';

const EMPTY_GROUPS: SidebarItemGroup[] = [];
interface Override {
  base: readonly SidebarItemGroup[];
  groups: SidebarItemGroupView[];
  token: number;
  generation: number;
  scope: SidebarItemGroupScope;
}
function key(scope: SidebarItemGroupScope): string {
  return scope.appAdvisor
    ? 'app-advisor'
    : `workspace:${scope.workspaceLocalId}`;
}
interface PlacementShell {
  readonly workspaces: readonly {
    localId: string;
    type?: string;
    itemGroups?: readonly SidebarItemGroup[];
  }[];
  readonly worktrees: readonly {
    localId: string;
    workspaceLocalId: string;
    order?: number;
    pinned?: boolean;
    hidden?: boolean;
  }[];
  readonly standaloneChats: readonly (SidebarPlacementChat & {
    archived?: boolean;
    workEntryPinned?: boolean;
  })[];
  readonly appAdvisorItemGroups?: readonly SidebarItemGroup[];
}
function projected(
  snapshot: Pick<PlacementShell, 'workspaces' | 'appAdvisorItemGroups'>,
  scope: SidebarItemGroupScope,
): readonly SidebarItemGroup[] {
  return scope.appAdvisor
    ? (snapshot.appAdvisorItemGroups ?? EMPTY_GROUPS)
    : (snapshot.workspaces.find((w) => w.localId === scope.workspaceLocalId)
        ?.itemGroups ?? EMPTY_GROUPS);
}
/**
 * `requested` is where a moved row asked to go; the shared model shows it
 * there while the projected row order still predates the move. A created row
 * passes none: it arrives already ordered.
 */
function membership(
  groups: readonly SidebarItemGroupView[],
  itemId: string,
  groupId: string | null,
  requested?: SidebarItemGroupPosition,
): SidebarItemGroupView[] {
  if (groupId !== null && !groups.some((g) => g.id === groupId))
    return [...groups];
  return moveSidebarItemMembership(groups, itemId, groupId)
    .map((g): SidebarItemGroupView => {
      const joins = g.id === groupId;
      // A later move can be anchored on the slot an earlier one made, so the
      // joining group keeps every request in order; the others drop the row.
      const pending = joins
        ? g.pendingPlacements
        : g.pendingPlacements?.filter((p) => p.itemId !== itemId);
      return {
        ...g,
        ...(joins && requested
          ? {
              pendingPlacements: [...(pending ?? []), { itemId, ...requested }],
            }
          : pending
            ? { pendingPlacements: pending }
            : {}),
      };
    })
    .filter(isSidebarItemGroupRetained);
}
function position(drop: SidebarItemGroupDrop): SidebarItemGroupPosition {
  return drop.before !== undefined
    ? { before: drop.before }
    : drop.after !== undefined
      ? { after: drop.after }
      : {};
}

function remoteControlPlacementSnapshot(
  shell: PlacementShell,
  scope: SidebarItemGroupScope,
): SidebarPlacementSnapshot {
  const workspaceId = scope.workspaceLocalId;
  const workspace = shell.workspaces.find(
    (entry) => entry.localId === workspaceId,
  );
  if (workspace?.type !== 'cowork') {
    // A code project's rows, in the order the desktop lists them.
    const rows = shell.worktrees
      .filter((row) => row.workspaceLocalId === workspaceId)
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    // No stack units: the projection carries each row's structural parent
    // but not the desktop's grouping preference or a row's ungroup override,
    // so every row stays placeable. The desktop pushes the order it wrote,
    // which carries any stacked rows to their root.
    return {
      order: rows.map((row) => row.localId),
      groups: projected(shell, scope),
      movableItemIds: new Set(
        rows
          .filter((row) => row.pinned !== true && row.hidden !== true)
          .map((row) => row.localId),
      ),
      pinnedItemIds: new Set(
        rows
          .filter((row) => row.pinned === true && row.hidden !== true)
          .map((row) => row.localId),
      ),
    };
  }
  const chats = shell.standaloneChats.filter(
    (chat) =>
      chat.projectLocalId === workspaceId && !chat.archived && chat.workEntryId,
  );
  const entries = new Map(chats.map((chat) => [chat.workEntryId ?? '', chat]));
  const order = Array.from(entries.keys()).sort(
    (a, b) =>
      (entries.get(a)?.workEntryOrder ?? 0) -
      (entries.get(b)?.workEntryOrder ?? 0),
  );
  return {
    order,
    groups: projected(shell, scope),
    movableItemIds: new Set(
      order.filter((id) => !entries.get(id)?.workEntryPinned),
    ),
    pinnedItemIds: new Set(
      order.filter((id) => entries.get(id)?.workEntryPinned === true),
    ),
  };
}

/** Preserve legacy editor acknowledgement timing without changing the command transport. */
async function waitForSidebarProjection(owner: CanopyClient): Promise<void> {
  try {
    await owner.query('session.snapshot', {});
  } catch {
    /* The command already committed; a later snapshot can reconcile it. */
  }
}

/** Interface-only optimism. New projections and connection generations supersede it; the desktop remains the writer. */
export function useRemoteControlSidebarItemGroups(
  snapshot: RemoteControlSessionShellState,
  client: CanopyClient | null,
  canMutate: (scope: SidebarItemGroupScope) => boolean,
  onError: (error: unknown) => void,
): {
  state: RemoteControlSessionShellState;
  commandsFor: (
    scope: SidebarItemGroupScope,
  ) => CodeSidebarItemGroupCommands | undefined;
  captureCreatedItem: (
    scope: SidebarItemGroupScope,
    groupId: string,
  ) => (itemId: string) => boolean;
} {
  const [overrides, setOverrides] = useState<ReadonlyMap<string, Override>>(
    new Map(),
  );
  const [connection, setConnection] = useState({
    client,
    status: snapshot.connectionStatus,
    generation: 0,
  });
  if (
    connection.client !== client ||
    connection.status !== snapshot.connectionStatus
  ) {
    setConnection({
      client,
      status: snapshot.connectionStatus,
      generation: connection.generation + 1,
    });
  }
  const generation =
    connection.client !== client ||
    connection.status !== snapshot.connectionStatus
      ? connection.generation + 1
      : connection.generation;
  const validOverrides = new Map(
    [...overrides].filter(
      ([, overlay]) =>
        overlay.generation === generation && canMutate(overlay.scope),
    ),
  );
  if (validOverrides.size !== overrides.size) setOverrides(validOverrides);
  const latest = useRef({
    snapshot,
    client,
    canMutate,
    onError,
    overrides: validOverrides,
    generation,
  });
  useLayoutEffect(() => {
    latest.current = {
      snapshot,
      client,
      canMutate,
      onError,
      overrides: validOverrides,
      generation,
    };
  });
  const scopeWrites = useRef(createSidebarPlacementWriteQueue());
  const saveInScope = <T>(
    scope: SidebarItemGroupScope,
    operation: () => Promise<T>,
  ): Promise<T> => {
    const ownerGeneration = latest.current.generation;
    return scopeWrites.current(`${ownerGeneration}:${key(scope)}`, () => {
      if (ownerGeneration !== latest.current.generation)
        return Promise.reject(new Error('Sidebar context changed'));
      return operation();
    });
  };
  const placements = useRef(
    new Map<
      string,
      {
        generation: number;
        scope: SidebarItemGroupScope;
        store: SidebarPlacementStore;
        unsubscribe: () => void;
      }
    >(),
  );
  const [placementViews, setPlacementViews] = useState<
    ReadonlyMap<
      string,
      {
        generation: number;
        scope: SidebarItemGroupScope;
        rendered: SidebarPlacementSnapshot;
      }
    >
  >(new Map());
  const placementAvailable = (scope: SidebarItemGroupScope): boolean => {
    const workspace = snapshot.workspaces.find(
      (entry) => entry.localId === scope.workspaceLocalId,
    );
    // Every project the connected desktop writes, code and Cowork alike.
    return (
      canMutate(scope) &&
      workspace !== undefined &&
      workspace.backend !== 'cloud'
    );
  };
  const validPlacementViews = new Map(
    Array.from(placementViews).filter(
      ([, placement]) =>
        placement.generation === generation &&
        placementAvailable(placement.scope),
    ),
  );
  if (validPlacementViews.size !== placementViews.size)
    setPlacementViews(validPlacementViews);
  useLayoutEffect(() => {
    for (const [scopeKey, placement] of Array.from(placements.current)) {
      if (
        placement.generation !== generation ||
        !placementAvailable(placement.scope)
      ) {
        placement.unsubscribe();
        placement.store.dispose();
        placements.current.delete(scopeKey);
      }
    }
  });
  useLayoutEffect(
    () => () => {
      // Navigation releases the view, while already-admitted writes finish for their owner.
      for (const placement of Array.from(placements.current.values()))
        placement.unsubscribe();
      placements.current.clear();
    },
    [],
  );
  const placementFor = (
    scope: SidebarItemGroupScope,
  ): SidebarPlacementStore | undefined => {
    if (scope.appAdvisor || !client) return undefined;
    const workspaceId = scope.workspaceLocalId;
    const workspace = snapshot.workspaces.find(
      (entry) => entry.localId === workspaceId,
    );
    if (!workspace || workspace.backend === 'cloud') return undefined;
    const current = placements.current.get(key(scope));
    if (current?.generation === generation) return current.store;
    const owner = client;
    const store = createSidebarPlacementStore(
      remoteControlPlacementSnapshot(snapshot, scope),
      {
        save: (request) =>
          saveInScope(scope, () =>
            executeRemoteControlSidebarItemGroupCommand(
              owner,
              'sidebar.itemGroups.moveItem',
              request,
            ),
          ),
        saveGroupMove: (request) =>
          saveInScope(scope, () =>
            executeRemoteControlSidebarItemGroupCommand(
              owner,
              'sidebar.itemGroups.moveGroup',
              request,
            ),
          ),
        read: async (): Promise<SidebarPlacementSnapshot> =>
          remoteControlPlacementSnapshot(
            await owner.query('session.snapshot', {}),
            scope,
          ),
        classifyFailure: () => 'uncertain',
      },
    );
    const unsubscribe = store.subscribe(() => {
      if (
        latest.current.generation === generation &&
        latest.current.client === owner
      )
        setPlacementViews((views) =>
          new Map(views).set(key(scope), {
            generation,
            scope,
            rendered: store.getState().rendered,
          }),
        );
    });
    placements.current.set(key(scope), {
      generation,
      scope,
      store,
      unsubscribe,
    });
    return store;
  };

  useLayoutEffect(() => {
    for (const placement of Array.from(placements.current.values())) {
      if (placement.generation !== generation) continue;
      // A pushed projection is trusted; the store reads the desktop again
      // only for a write a failure left uncertain.
      placement.store.updateInventory(
        remoteControlPlacementSnapshot(snapshot, placement.scope),
      );
    }
  }, [snapshot, generation]);
  const sequence = useRef(0);
  const queues = useRef(new Map<string, Promise<unknown>>());
  const read = (scope: SidebarItemGroupScope): readonly SidebarItemGroup[] => {
    const base = projected(latest.current.snapshot, scope);
    const overlay = latest.current.overrides.get(key(scope));
    return latest.current.canMutate(scope) && overlay?.base === base
      ? overlay.groups
      : (placements.current.get(key(scope))?.store.getState().rendered.groups ??
          base);
  };
  const publish = (
    scope: SidebarItemGroupScope,
    groups: readonly SidebarItemGroupView[],
    token: number,
  ): void => {
    const base = projected(latest.current.snapshot, scope);
    const priorGroups = read(scope);
    const previousOverride = latest.current.overrides.get(key(scope));
    const previousGroups = previousOverride?.groups;
    // A newer owner projection already places every row it lists.
    const sameBase = previousOverride?.base === base;
    const visibleGroups: SidebarItemGroupView[] = groups.map((group) => {
      const prior = priorGroups.find((item) => item.id === group.id);
      const previous = previousGroups?.find((item) => item.id === group.id);
      const authoritative = base.find((item) => item.id === group.id);
      const retainedMemberIds =
        previous?.retainedMemberIds ??
        (authoritative &&
        (authoritative.memberIds.length !== group.memberIds.length ||
          authoritative.memberIds.some(
            (id, index) => id !== group.memberIds[index],
          ))
          ? authoritative.memberIds
          : undefined);
      // A metadata edit is normalized to registry shape; keep where a row
      // that joined earlier asked to go for as long as it is still a member.
      const pendingPlacements =
        group.pendingPlacements ??
        (sameBase
          ? previous?.pendingPlacements?.filter((entry) =>
              group.memberIds.includes(entry.itemId),
            )
          : undefined);
      return {
        ...group,
        collapsed: prior
          ? resolveSidebarItemGroupCollapsed(group, prior.memberIds.length)
          : group.collapsed,
        ...(retainedMemberIds ? { retainedMemberIds } : {}),
        ...(pendingPlacements?.length ? { pendingPlacements } : {}),
      };
    });
    const next = new Map(latest.current.overrides).set(key(scope), {
      base,
      groups: visibleGroups,
      token,
      scope,
      generation: latest.current.generation,
    });
    latest.current.overrides = next;
    setOverrides(next);
  };
  async function mutate<T>(
    scope: SidebarItemGroupScope,
    optimistic: (groups: readonly SidebarItemGroup[]) => SidebarItemGroup[],
    operation: (owner: CanopyClient) => Promise<T>,
    confirmed?: (
      groups: readonly SidebarItemGroup[],
      result: T,
    ) => SidebarItemGroup[],
  ): Promise<T> {
    const owner = latest.current.client;
    const ownerGeneration = latest.current.generation;
    const scopeKey = key(scope);
    const placement = placementFor(scope);
    if (placement && owner)
      return placement.changeGroups(
        optimistic,
        () => saveInScope(scope, () => operation(owner)),
        confirmed,
      );
    const run = async (): Promise<T> => {
      if (
        !owner ||
        latest.current.client !== owner ||
        latest.current.generation !== ownerGeneration ||
        !latest.current.canMutate(scope)
      )
        throw new Error(
          'Sidebar grouping is unavailable on the connected desktop.',
        );
      const previous = latest.current.overrides.get(scopeKey);
      const commandBase = projected(latest.current.snapshot, scope);
      const token = ++sequence.current;
      publish(scope, optimistic(read(scope)), token);
      let result: T;
      try {
        result = await saveInScope(scope, () => operation(owner));
        await waitForSidebarProjection(owner);
      } catch (error) {
        const next = new Map(latest.current.overrides);
        if (next.get(scopeKey)?.token === token) {
          if (
            previous &&
            previous.base === projected(latest.current.snapshot, scope) &&
            previous.generation === latest.current.generation
          )
            next.set(scopeKey, previous);
          else next.delete(scopeKey);
        }
        latest.current.overrides = next;
        setOverrides(next);
        throw error;
      }
      if (
        confirmed &&
        latest.current.client === owner &&
        latest.current.generation === ownerGeneration &&
        projected(latest.current.snapshot, scope) === commandBase &&
        latest.current.canMutate(scope)
      )
        publish(scope, confirmed(read(scope), result), token);
      return result;
    };
    const pending = (queues.current.get(scopeKey) ?? Promise.resolve())
      .catch(() => undefined)
      .then(run);
    queues.current.set(scopeKey, pending);
    try {
      return await pending;
    } finally {
      if (queues.current.get(scopeKey) === pending)
        queues.current.delete(scopeKey);
    }
  }
  const commandsFor = (
    scope: SidebarItemGroupScope,
  ): CodeSidebarItemGroupCommands | undefined => {
    if (!client || !canMutate(scope)) return undefined;
    const report = (promise: Promise<unknown>): void => {
      void promise.catch((error) => latest.current.onError(error));
    };
    const settled = (promise: Promise<unknown>): Promise<void | false> =>
      promise.then(
        () => undefined,
        (error) => {
          latest.current.onError(error);
          return false;
        },
      );
    const withVisibleProjection = <T>(operation: Promise<T>): Promise<T> => {
      const placement = placements.current.get(key(scope));
      return placement?.generation === latest.current.generation
        ? operation.then(async (result): Promise<T> => {
            await placement.store.afterReconciliation();
            return result;
          })
        : operation;
    };
    return {
      create: (itemId) =>
        withVisibleProjection(
          mutate(
            scope,
            (g) => [...g],
            (owner) =>
              executeRemoteControlSidebarItemGroupCommand(
                owner,
                'sidebar.itemGroups.create',
                { scope, itemId },
              ),
            (groups, created) => {
              const previous = groups
                .filter((g) => g.id !== created.id)
                .map((g) => ({
                  ...g,
                  memberIds: g.memberIds.filter(
                    (id) => !created.memberIds.includes(id),
                  ),
                }))
                .filter(isSidebarItemGroupRetained);
              return [...previous, created];
            },
          ),
        ),
      update: (groupId, patch) =>
        settled(
          withVisibleProjection(
            mutate(
              scope,
              (groups) =>
                readProjectedSidebarItemGroups(
                  groups.map((group) => {
                    if (group.id !== groupId) return group;
                    // Keep the editor mounted until deletion is confirmed.
                    if (
                      patch.keepWhenEmpty === false &&
                      group.memberIds.length === 0
                    )
                      return group;
                    const color = patch.color ?? group.color;
                    const label = resolveSidebarItemGroupLabel({
                      name: patch.name,
                      labelHidden: patch.labelHidden,
                      previous: group,
                      others: groups.filter((other) => other.id !== groupId),
                    });
                    const updated = {
                      ...group,
                      ...patch,
                      name: label.name,
                      color,
                    };
                    if (label.labelHidden) updated.labelHidden = true;
                    else delete updated.labelHidden;
                    return updated;
                  }),
                ),
              (owner) =>
                executeRemoteControlSidebarItemGroupCommand(
                  owner,
                  'sidebar.itemGroups.update',
                  {
                    scope,
                    groupId,
                    ...patch,
                  },
                ),
              patch.keepWhenEmpty === false
                ? (groups) =>
                    groups.filter(
                      (group) =>
                        group.id !== groupId || group.memberIds.length > 0,
                    )
                : undefined,
            ),
          ),
        ),
      ungroup: (groupId) =>
        report(
          mutate(
            scope,
            (groups) => groups.filter((g) => g.id !== groupId),
            (owner) =>
              executeRemoteControlSidebarItemGroupCommand(
                owner,
                'sidebar.itemGroups.ungroup',
                { scope, groupId },
              ),
          ),
        ),
      moveItem: (itemId, drop) => {
        const placement = placementFor(scope);
        if (placement) {
          report(
            placement.move(
              {
                scope,
                itemId,
                groupId: drop.groupId,
                ...(drop.membershipOnly ? {} : position(drop)),
              },
              drop.membershipOnly,
            ),
          );
          return;
        }
        report(
          mutate(
            scope,
            (groups) =>
              membership(
                groups,
                itemId,
                drop.groupId,
                drop.membershipOnly ? {} : position(drop),
              ),
            (owner) =>
              executeRemoteControlSidebarItemGroupCommand(
                owner,
                'sidebar.itemGroups.moveItem',
                {
                  scope,
                  itemId,
                  groupId: drop.groupId,
                  ...(drop.membershipOnly ? {} : position(drop)),
                },
              ),
          ),
        );
      },
      moveGroup: (groupId, drop) => {
        const placement = placementFor(scope);
        if (placement) {
          report(placement.moveGroup({ scope, groupId, ...position(drop) }));
          return;
        }
        report(
          mutate(
            scope,
            (groups) => [...groups],
            (owner) =>
              executeRemoteControlSidebarItemGroupCommand(
                owner,
                'sidebar.itemGroups.moveGroup',
                {
                  scope,
                  groupId,
                  ...position(drop),
                },
              ),
          ),
        );
      },
    };
  };
  const readForRender = (
    scope: SidebarItemGroupScope,
  ): readonly SidebarItemGroup[] => {
    const base = projected(snapshot, scope);
    const overlay = validOverrides.get(key(scope));
    const placement = validPlacementViews.get(key(scope));
    const placed =
      canMutate(scope) && placement?.generation === generation
        ? placement.rendered.groups
        : base;
    return canMutate(scope) && overlay?.base === base ? overlay.groups : placed;
  };
  const grouped = projectRemoteControlSidebarItemGroups(
    snapshot,
    readForRender,
  );
  const orders = Object.fromEntries(
    Array.from(validPlacementViews)
      .filter(
        ([, placement]) =>
          placement.generation === generation && canMutate(placement.scope),
      )
      .map(([scopeKey, placement]) => [scopeKey, placement.rendered.order]),
  );
  const state = projectSidebarPlacementOrders(grouped, orders);
  return {
    state,
    commandsFor,
    captureCreatedItem: (scope, groupId) => {
      const owner = latest.current.client;
      const ownerGeneration = latest.current.generation;
      const base = projected(latest.current.snapshot, scope);
      const scopeToken = latest.current.overrides.get(key(scope))?.token;
      return (itemId): boolean => {
        if (
          !owner ||
          latest.current.client !== owner ||
          latest.current.generation !== ownerGeneration ||
          !latest.current.canMutate(scope)
        )
          return false;
        const placement = placements.current.get(key(scope));
        if (placement?.generation === ownerGeneration) {
          void placement.store
            .changeGroups(
              (groups) => membership(groups, itemId, groupId),
              () => Promise.resolve(),
            )
            .catch((error: unknown) => latest.current.onError(error));
          return true;
        }
        // A newer projection or scope edit is already the better display fact.
        if (
          projected(latest.current.snapshot, scope) === base &&
          latest.current.overrides.get(key(scope))?.token === scopeToken
        )
          publish(
            scope,
            membership(read(scope), itemId, groupId),
            ++sequence.current,
          );
        return true;
      };
    },
  };
}
