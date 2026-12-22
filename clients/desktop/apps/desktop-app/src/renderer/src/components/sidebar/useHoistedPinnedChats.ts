import { useEffect, useMemo, useRef, useState } from 'react';
import { isWebCoreScope } from '@/lib/chat-authority';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { resolveArchiveRetentionDays } from '@canopy/desktop-shared/lib/archive-retention';
import type {
  CoworkSidebarItem,
  CoworkWorkEntryMeta,
  SidebarSortMode,
} from '@canopy/desktop-shared/types';
import {
  hoistedPinnedChatKey,
  orderHoistedPinnedChats,
  resolveSidebarSortMode,
  workEntryRecencyMs,
} from '@canopy/ui-app/sidebar';
import { orderWorkEntryRows } from '@/lib/sidebar-ordering';
import { useNavigationStore } from '@/stores/navigationStore';
import {
  observeCoworkSidebarEntries,
  sidebarItemGroupScopeKey,
  useSidebarItemGroupsStore,
} from '@/stores/sidebarItemGroupsStore';
import { useDesktopSidebarSections } from '@/stores/sidebarSectionsStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import {
  useAppAdvisorDockedPageOpen,
  useMorePageOpen,
} from './useSelectedCoworkEntryId';

const EMPTY_WORK_ENTRIES: readonly CoworkWorkEntryMeta[] = [];

export interface HoistedDesktopPinnedChat {
  readonly hoistedKey: string;
  readonly workspace: CoworkSidebarItem;
  readonly entry: CoworkWorkEntryMeta;
  readonly originFolderName: string | undefined;
  readonly effectiveRetentionDays: number;
}

export const EMPTY_HOISTED_PINNED_CHATS: readonly HoistedDesktopPinnedChat[] =
  [];

export interface CollectHoistedDesktopPinnedChatsInput {
  readonly chatsWorkspace: CoworkSidebarItem | undefined;
  readonly coworkFolders: readonly CoworkSidebarItem[];
  readonly activeChatProjectId: string | null;
  readonly activeWorkEntries: readonly CoworkWorkEntryMeta[];
  readonly sidebarEntriesByProject: Readonly<
    Record<string, readonly CoworkWorkEntryMeta[] | undefined>
  >;
  readonly orderByScope: Readonly<
    Record<string, readonly string[] | undefined>
  >;
  readonly entrySortMode: SidebarSortMode;
  readonly pinnedChatOrder?: readonly string[];
}

function placedEntriesForWorkspace(
  storedWorkEntries: readonly CoworkWorkEntryMeta[],
  placementOrder: readonly string[] | undefined,
  mode: SidebarSortMode,
): CoworkWorkEntryMeta[] {
  if (!placementOrder || mode !== 'manual') return [...storedWorkEntries];
  const entries = new Map(storedWorkEntries.map((entry) => [entry.id, entry]));
  return [
    ...placementOrder.flatMap((id) => {
      const entry = entries.get(id);
      entries.delete(id);
      return entry ? [entry] : [];
    }),
    ...Array.from(entries.values()),
  ];
}

export function shouldEagerLoadHoistedWorkspace(
  workspace: Pick<CoworkSidebarItem, 'workEntryCount' | 'pinnedWorkEntryCount'>,
): boolean {
  if (workspace.pinnedWorkEntryCount !== undefined) {
    return workspace.pinnedWorkEntryCount > 0;
  }
  return (workspace.workEntryCount ?? 0) > 0;
}

export function collectHoistedDesktopPinnedChats({
  chatsWorkspace,
  coworkFolders,
  activeChatProjectId,
  activeWorkEntries,
  sidebarEntriesByProject,
  orderByScope,
  entrySortMode,
  pinnedChatOrder,
}: CollectHoistedDesktopPinnedChatsInput): HoistedDesktopPinnedChat[] {
  if (!chatsWorkspace) return [];
  const workspaces: CoworkSidebarItem[] = [
    chatsWorkspace,
    ...coworkFolders.filter((folder) => folder.id !== chatsWorkspace.id),
  ];

  const collected: HoistedDesktopPinnedChat[] = [];
  for (const ws of workspaces) {
    const rawEntries =
      ws.id === activeChatProjectId
        ? activeWorkEntries
        : (sidebarEntriesByProject[ws.id] ?? EMPTY_WORK_ENTRIES);
    const wsSortMode = resolveSidebarSortMode(ws.itemSortMode);
    const scopeKey = sidebarItemGroupScopeKey({ workspaceLocalId: ws.id });
    const placed = placedEntriesForWorkspace(
      rawEntries,
      orderByScope[scopeKey],
      wsSortMode,
    );
    const orderedPinned = orderWorkEntryRows(
      placed.filter((entry) => entry.pinned === true),
      wsSortMode,
    );
    if (orderedPinned.length === 0) continue;
    const originFolderName = ws.id === chatsWorkspace.id ? undefined : ws.name;
    const effectiveRetentionDays = resolveArchiveRetentionDays(
      'cowork',
      ws.archiveRetentionDays,
    );
    for (const entry of orderedPinned) {
      collected.push({
        hoistedKey: hoistedPinnedChatKey(ws.id, entry.id),
        workspace: ws,
        entry,
        originFolderName,
        effectiveRetentionDays,
      });
    }
  }

  return orderHoistedPinnedChats(collected, {
    mode: entrySortMode,
    pinnedChatOrder,
    getKey: (item) => item.hoistedKey,
    getRecencyMs: (item) => workEntryRecencyMs(item.entry),
  });
}

export interface UseHoistedPinnedChatsResult {
  readonly hoistedPinnedChats: readonly HoistedDesktopPinnedChat[];
  readonly selectedHoistedChat: HoistedDesktopPinnedChat | undefined;
}

export function useHoistedPinnedChats({
  chatsWorkspace,
  coworkFolders,
  pinnedChatsContextKey,
  enabled = true,
}: {
  readonly chatsWorkspace: CoworkSidebarItem | undefined;
  readonly coworkFolders: readonly CoworkSidebarItem[];
  readonly pinnedChatsContextKey: string;
  readonly enabled?: boolean;
}): UseHoistedPinnedChatsResult {
  const activeChatProjectId = useStandaloneChatStore(
    (s) => s.activeChatProjectId,
  );
  const activeWorkEntryId = useStandaloneChatStore((s) => s.activeWorkEntryId);
  const activeWorkEntries = useStandaloneChatStore((s) => s.workEntries);
  const sidebarEntriesByProject = useStandaloneChatStore(
    (s) => s.sidebarEntriesByProject,
  );
  const loadSidebarProjectEntries = useStandaloneChatStore(
    (s) => s.loadSidebarProjectEntries,
  );
  const orderByScope = useSidebarItemGroupsStore((s) => s.orderByScope);
  const sectionSortMode = useDesktopSidebarSections(
    (s) => s.rendered.sort.chats,
  );
  const pinnedChatOrder = useDesktopSidebarSections(
    (s) => s.rendered.pinnedChatOrder[pinnedChatsContextKey],
  );
  const entrySortMode = resolveSidebarSortMode(
    sectionSortMode ?? chatsWorkspace?.itemSortMode,
  );

  const inFlightLoadsRef = useRef<Set<string>>(new Set());
  const failedLoadsRef = useRef<
    Map<string, { signature: string; count: number }>
  >(new Map());
  const retryTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(
    new Map(),
  );
  const disposedRef = useRef(false);
  const [retryTick, setRetryTick] = useState(0);

  useEffect(() => {
    disposedRef.current = false;
    const timers = retryTimersRef.current;
    return (): void => {
      disposedRef.current = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, []);

  // Eagerly load Work Entry lists only for inactive Cowork folders whose
  // sidebar summary reports at least one pinned entry, retrying transient
  // failures with bounded exponential backoff while the folder stays in scope.
  useEffect(() => {
    const clearRetryTimer = (workspaceId: string): void => {
      const existing = retryTimersRef.current.get(workspaceId);
      if (existing !== undefined) {
        clearTimeout(existing);
        retryTimersRef.current.delete(workspaceId);
      }
    };

    if (!enabled || !chatsWorkspace) {
      for (const timer of retryTimersRef.current.values()) clearTimeout(timer);
      retryTimersRef.current.clear();
      failedLoadsRef.current.clear();
      return;
    }

    const candidates = [chatsWorkspace, ...coworkFolders];
    const eligibleIds = new Set<string>();
    for (const ws of candidates) {
      if (ws.id === activeChatProjectId) continue;
      if (isWebCoreScope(ws.id)) continue;
      if (!shouldEagerLoadHoistedWorkspace(ws)) continue;
      if (sidebarEntriesByProject[ws.id] !== undefined) continue;
      eligibleIds.add(ws.id);
    }
    for (const trackedId of Array.from(retryTimersRef.current.keys())) {
      if (!eligibleIds.has(trackedId)) clearRetryTimer(trackedId);
    }
    for (const trackedId of Array.from(failedLoadsRef.current.keys())) {
      if (!eligibleIds.has(trackedId)) failedLoadsRef.current.delete(trackedId);
    }

    for (const ws of candidates) {
      if (!eligibleIds.has(ws.id)) continue;
      if (inFlightLoadsRef.current.has(ws.id)) continue;
      const signature = `${pinnedChatsContextKey}:${ws.pinnedWorkEntryCount ?? ''}:${ws.workEntryCount ?? ''}:${ws.lastActivityAt ?? ''}`;
      const priorFailure = failedLoadsRef.current.get(ws.id);
      if (priorFailure && priorFailure.signature !== signature) {
        clearRetryTimer(ws.id);
        failedLoadsRef.current.delete(ws.id);
      }
      if (retryTimersRef.current.has(ws.id)) continue;
      const failureCount = failedLoadsRef.current.get(ws.id)?.count ?? 0;
      if (failureCount >= 5) continue;

      inFlightLoadsRef.current.add(ws.id);
      void loadSidebarProjectEntries(ws.id)
        .then((): void => {
          inFlightLoadsRef.current.delete(ws.id);
          clearRetryTimer(ws.id);
          failedLoadsRef.current.delete(ws.id);
        })
        .catch((error: unknown): void => {
          inFlightLoadsRef.current.delete(ws.id);
          const nextCount = failureCount + 1;
          if (failureCount === 0) {
            reportClientAppError(error);
          }
          if (disposedRef.current) return;
          failedLoadsRef.current.set(ws.id, { signature, count: nextCount });
          if (nextCount < 5 && !retryTimersRef.current.has(ws.id)) {
            const delayMs = Math.min(16_000, 1_000 * 2 ** (nextCount - 1));
            const timer = setTimeout((): void => {
              retryTimersRef.current.delete(ws.id);
              if (!disposedRef.current) {
                setRetryTick((tick) => tick + 1);
              }
            }, delayMs);
            retryTimersRef.current.set(ws.id, timer);
          }
        });
    }
  }, [
    enabled,
    chatsWorkspace,
    coworkFolders,
    pinnedChatsContextKey,
    activeChatProjectId,
    sidebarEntriesByProject,
    loadSidebarProjectEntries,
    retryTick,
  ]);

  const hoistedPinnedChats = useMemo(
    () =>
      !enabled || chatsWorkspace === undefined
        ? EMPTY_HOISTED_PINNED_CHATS
        : collectHoistedDesktopPinnedChats({
            chatsWorkspace,
            coworkFolders,
            activeChatProjectId,
            activeWorkEntries,
            sidebarEntriesByProject,
            orderByScope,
            entrySortMode,
            pinnedChatOrder,
          }),
    [
      enabled,
      chatsWorkspace,
      coworkFolders,
      activeChatProjectId,
      activeWorkEntries,
      sidebarEntriesByProject,
      orderByScope,
      entrySortMode,
      pinnedChatOrder,
    ],
  );

  // Keep item-group stores hydrated and entry snapshots observed for any
  // collapsed Cowork folder contributing hoisted pinned chats, so `Group >`
  // works from the hoisted row without expanding its origin folder first.
  const hoistedFolderIdsKey = useMemo(
    () =>
      [...new Set(hoistedPinnedChats.map((item) => item.workspace.id))].join(
        '\n',
      ),
    [hoistedPinnedChats],
  );
  const hydratingScopesRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!hoistedFolderIdsKey) return;
    for (const workspaceId of hoistedFolderIdsKey.split('\n')) {
      const scope = { workspaceLocalId: workspaceId };
      const scopeKey = sidebarItemGroupScopeKey(scope);
      if (
        useSidebarItemGroupsStore.getState().byScope[scopeKey] !== undefined ||
        hydratingScopesRef.current.has(scopeKey)
      ) {
        continue;
      }
      hydratingScopesRef.current.add(scopeKey);
      void useSidebarItemGroupsStore
        .getState()
        .hydrate(scope)
        .catch((error: unknown): void => {
          reportClientAppError(error);
        })
        .finally((): void => {
          hydratingScopesRef.current.delete(scopeKey);
        });
    }
  }, [hoistedFolderIdsKey, pinnedChatsContextKey]);

  const hoistedFolderInventoryKey = useMemo(() => {
    if (!hoistedFolderIdsKey) return '';
    return hoistedFolderIdsKey
      .split('\n')
      .map((workspaceId) => {
        const entries =
          workspaceId === activeChatProjectId
            ? activeWorkEntries
            : (sidebarEntriesByProject[workspaceId] ?? EMPTY_WORK_ENTRIES);
        const summary = entries
          .map((entry) => `${entry.id}:${entry.pinned === true ? '1' : '0'}`)
          .join(',');
        return `${workspaceId}=${summary}`;
      })
      .join('\n');
  }, [
    hoistedFolderIdsKey,
    activeChatProjectId,
    activeWorkEntries,
    sidebarEntriesByProject,
  ]);
  const observedInventoryRef = useRef<{
    contextKey: string;
    byFolder: Map<string, string>;
  }>({
    contextKey: pinnedChatsContextKey,
    byFolder: new Map(),
  });
  useEffect(() => {
    if (observedInventoryRef.current.contextKey !== pinnedChatsContextKey) {
      observedInventoryRef.current = {
        contextKey: pinnedChatsContextKey,
        byFolder: new Map(),
      };
    }
    const currentByFolder = new Map<string, string>();
    if (hoistedFolderInventoryKey) {
      for (const line of hoistedFolderInventoryKey.split('\n')) {
        const separator = line.indexOf('=');
        if (separator > 0) {
          currentByFolder.set(
            line.slice(0, separator),
            line.slice(separator + 1),
          );
        }
      }
    }
    const state = useStandaloneChatStore.getState();
    for (const trackedId of Array.from(
      observedInventoryRef.current.byFolder.keys(),
    )) {
      if (!currentByFolder.has(trackedId)) {
        const entries =
          trackedId === state.activeChatProjectId
            ? state.workEntries
            : (state.sidebarEntriesByProject[trackedId] ?? EMPTY_WORK_ENTRIES);
        observeCoworkSidebarEntries(trackedId, entries);
        observedInventoryRef.current.byFolder.delete(trackedId);
      }
    }
    for (const [workspaceId, summary] of currentByFolder) {
      if (observedInventoryRef.current.byFolder.get(workspaceId) === summary) {
        continue;
      }
      observedInventoryRef.current.byFolder.set(workspaceId, summary);
      const entries =
        workspaceId === state.activeChatProjectId
          ? state.workEntries
          : (state.sidebarEntriesByProject[workspaceId] ?? EMPTY_WORK_ENTRIES);
      observeCoworkSidebarEntries(workspaceId, entries);
    }
  }, [hoistedFolderInventoryKey, pinnedChatsContextKey]);

  const onChatPage = useNavigationStore((s) => s.activePage === 'chat');
  const morePageOpen = useMorePageOpen();
  const dockedPageOpen = useAppAdvisorDockedPageOpen();
  const selectedHoistedChat = useMemo(() => {
    if (
      !onChatPage ||
      morePageOpen ||
      dockedPageOpen ||
      activeChatProjectId === null ||
      activeWorkEntryId === null
    ) {
      return undefined;
    }
    return hoistedPinnedChats.find(
      (item) =>
        item.workspace.id === activeChatProjectId &&
        item.entry.id === activeWorkEntryId,
    );
  }, [
    onChatPage,
    morePageOpen,
    dockedPageOpen,
    activeChatProjectId,
    activeWorkEntryId,
    hoistedPinnedChats,
  ]);

  return { hoistedPinnedChats, selectedHoistedChat };
}
