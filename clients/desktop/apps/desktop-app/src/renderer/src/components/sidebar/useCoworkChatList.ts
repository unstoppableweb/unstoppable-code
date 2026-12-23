import { useEffect, useMemo } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type {
  CoworkWorkEntryMeta,
  SidebarSortMode,
} from '@canopy/desktop-shared/types';
import type { SidebarItemGroup as GroupData } from '@canopy/protocol/sidebar';
import {
  buildSidebarItemGroupBlocks,
  capSidebarItemGroupBlocks,
  resolveSidebarSortMode,
  workEntryRecencyMs,
  type SidebarItemGroupBlock,
} from '@canopy/ui-app/sidebar';
import { orderWorkEntryRows } from '@/lib/sidebar-ordering';
import type { CoworkEarlierChat } from '@/stores/coworkEarlierChatsStore';
import { useNavigationStore } from '@/stores/navigationStore';
import {
  sidebarItemGroupScopeKey,
  useSidebarItemGroupsStore,
} from '@/stores/sidebarItemGroupsStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { useMorePageOpen } from './useSelectedCoworkEntryId';

const EMPTY_ITEM_GROUPS: GroupData[] = [];
const EMPTY_WORK_ENTRIES: CoworkWorkEntryMeta[] = [];

export interface CoworkChatListInput {
  readonly workspaceId: string;
  readonly itemSortMode: SidebarSortMode | undefined;
  /** The list's cap; without one nothing is left off. */
  readonly maxEntries: number | undefined;
  /**
   * Exclude pinned entries from this workspace's in-flow list when the top
   * Chats section is visible and hoists them across folders. Default `false`.
   */
  readonly excludePinned?: boolean;
}

export interface CoworkChatList {
  readonly isActive: boolean;
  /** This project shows on the chat page. */
  readonly isActiveOnChatPage: boolean;
  readonly storedWorkEntries: CoworkWorkEntryMeta[];
  readonly storedSidebarEntriesLoaded: boolean;
  readonly openEmptyEntryId: string | null;
  readonly entrySortMode: SidebarSortMode;
  readonly scope: { readonly workspaceLocalId: string };
  readonly scopeKey: string;
  readonly itemGroups: GroupData[];
  readonly allVisibleWorkEntries: CoworkWorkEntryMeta[];
  readonly visibleWorkEntries: CoworkWorkEntryMeta[];
  readonly allItemBlocks: SidebarItemGroupBlock[];
  readonly itemBlocks: SidebarItemGroupBlock[];
  readonly cappedBlocks: {
    readonly visible: SidebarItemGroupBlock[];
    readonly hidden: SidebarItemGroupBlock[];
  };
  /** The chats the cap leaves off, in list order. */
  readonly earlierChats: CoworkEarlierChat[];
}

/**
 * A chat project's sidebar list, from the stores: its entries in the
 * project's order, grouped, then capped. The sidebar row renders it, and the
 * More page lists what the cap leaves off. Both read it here, so the More
 * page stays right when the row is unmounted (Activity in its place) and a
 * pin, an archive or a group change moves a chat across the cap.
 */
export function useCoworkChatList({
  workspaceId,
  itemSortMode,
  maxEntries,
  excludePinned = false,
}: CoworkChatListInput): CoworkChatList {
  const activeChatProjectId = useStandaloneChatStore(
    (s) => s.activeChatProjectId,
  );
  const isActive = workspaceId === activeChatProjectId;
  const activeWorkEntryId = useStandaloneChatStore((s) => s.activeWorkEntryId);

  const storedWorkEntries = useStandaloneChatStore((s) =>
    isActive
      ? s.workEntries
      : (s.sidebarEntriesByProject[workspaceId] ?? EMPTY_WORK_ENTRIES),
  );
  const storedSidebarEntriesLoaded = useStandaloneChatStore(
    (s) => s.sidebarEntriesByProject[workspaceId] !== undefined,
  );
  const isActiveOnChatPage = useNavigationStore(
    (s) => isActive && s.activePage === 'chat',
  );
  const listedEmptyEntryId = isActiveOnChatPage ? activeWorkEntryId : null;
  const morePageOpen = useMorePageOpen();
  const openEmptyEntryId = morePageOpen ? null : listedEmptyEntryId;
  const entrySortMode = resolveSidebarSortMode(itemSortMode);
  const scope = useMemo(
    () => ({ workspaceLocalId: workspaceId }),
    [workspaceId],
  );
  const scopeKey = sidebarItemGroupScopeKey(scope);
  const itemGroups = useSidebarItemGroupsStore(
    (state) => state.byScope[scopeKey] ?? EMPTY_ITEM_GROUPS,
  );
  useEffect(() => {
    void useSidebarItemGroupsStore
      .getState()
      .hydrate(scope)
      .catch((error: unknown): void => {
        reportClientAppError(error);
      });
  }, [scope]);
  const placementOrder = useSidebarItemGroupsStore(
    (state) => state.orderByScope[scopeKey],
  );
  const placedWorkEntries = useMemo(() => {
    if (!placementOrder || entrySortMode !== 'manual') return storedWorkEntries;
    const entries = new Map(
      storedWorkEntries.map((entry) => [entry.id, entry]),
    );
    return [
      ...placementOrder.flatMap((id) => {
        const entry = entries.get(id);
        entries.delete(id);
        return entry ? [entry] : [];
      }),
      ...Array.from(entries.values()),
    ];
  }, [storedWorkEntries, placementOrder, entrySortMode]);
  const allVisibleWorkEntries = useMemo(
    () =>
      orderWorkEntryRows(
        placedWorkEntries.filter(
          (entry) =>
            entry.hasUserChanges === true ||
            entry.pinned === true ||
            entry.lastMessageAt !== undefined ||
            entry.id === listedEmptyEntryId,
        ),
        entrySortMode,
      ),
    [placedWorkEntries, listedEmptyEntryId, entrySortMode],
  );
  const visibleWorkEntries = useMemo(
    () =>
      excludePinned
        ? allVisibleWorkEntries.filter((entry) => entry.pinned !== true)
        : allVisibleWorkEntries,
    [allVisibleWorkEntries, excludePinned],
  );
  // Build blocks from `allVisibleWorkEntries` first so groups whose members
  // are all hoisted as pinned retain their compact collapsed header in-flow.
  const allItemBlocks = useMemo(
    () =>
      buildSidebarItemGroupBlocks(
        allVisibleWorkEntries.map((entry) => ({
          rootId: entry.id,
          itemIds: [entry.id],
          pinned: entry.pinned,
          recencyMs: workEntryRecencyMs(entry),
        })),
        itemGroups,
        entrySortMode,
        openEmptyEntryId ?? undefined,
      ),
    [allVisibleWorkEntries, itemGroups, entrySortMode, openEmptyEntryId],
  );
  const itemBlocks = useMemo(
    () =>
      excludePinned
        ? allItemBlocks.filter(
            (block) =>
              !(block.kind === 'item' && block.units[0]?.pinned === true),
          )
        : allItemBlocks,
    [allItemBlocks, excludePinned],
  );
  const cappedBlocks = useMemo(
    () =>
      maxEntries === undefined
        ? { visible: itemBlocks, hidden: [] }
        : capSidebarItemGroupBlocks(
            itemBlocks,
            maxEntries,
            openEmptyEntryId ?? undefined,
          ),
    [itemBlocks, maxEntries, openEmptyEntryId],
  );
  const earlierChats = useMemo((): CoworkEarlierChat[] => {
    const byId = new Map(visibleWorkEntries.map((entry) => [entry.id, entry]));
    const shownInSidebar = new Set(
      cappedBlocks.visible
        .filter((block) => block.retainedSelection === true)
        .flatMap((block) => block.visibleItemIds),
    );
    return cappedBlocks.hidden.flatMap((block) =>
      block.units.flatMap((unit) =>
        unit.itemIds.flatMap((id): CoworkEarlierChat[] => {
          const entry =
            id === openEmptyEntryId || shownInSidebar.has(id)
              ? undefined
              : byId.get(id);
          return entry === undefined
            ? []
            : [
                {
                  id: entry.id,
                  title: entry.title,
                  ...(entry.lastMessageAt === undefined
                    ? {}
                    : { lastMessageAt: entry.lastMessageAt }),
                  pinned: entry.pinned === true,
                  done: entry.status === 'done',
                },
              ];
        }),
      ),
    );
  }, [cappedBlocks, visibleWorkEntries, openEmptyEntryId]);

  return {
    isActive,
    isActiveOnChatPage,
    storedWorkEntries,
    storedSidebarEntriesLoaded,
    openEmptyEntryId,
    entrySortMode,
    scope,
    scopeKey,
    itemGroups,
    allVisibleWorkEntries,
    visibleWorkEntries,
    allItemBlocks,
    itemBlocks,
    cappedBlocks,
    earlierChats,
  };
}
