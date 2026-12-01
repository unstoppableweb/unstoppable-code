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
  readonly visibleWorkEntries: CoworkWorkEntryMeta[];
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
}: CoworkChatListInput): CoworkChatList {
  const activeChatProjectId = useStandaloneChatStore(
    (s) => s.activeChatProjectId,
  );
  const isActive = workspaceId === activeChatProjectId;
  const activeWorkEntryId = useStandaloneChatStore((s) => s.activeWorkEntryId);

  // The active project's live Work Entry list when this row IS the active
  // project, otherwise its lazily loaded sidebar snapshot. Returns a stable
  // reference when unrelated projects change, so inactive rows don't
  // re-render on every store update. Absent-key fallbacks MUST be the
  // module-level EMPTY constants (a fresh [] per snapshot infinite-loops
  // React's useSyncExternalStore).
  const storedWorkEntries = useStandaloneChatStore((s) =>
    isActive
      ? s.workEntries
      : (s.sidebarEntriesByProject[workspaceId] ?? EMPTY_WORK_ENTRIES),
  );
  const storedSidebarEntriesLoaded = useStandaloneChatStore(
    (s) => s.sidebarEntriesByProject[workspaceId] !== undefined,
  );
  // Empty tasks stay out of the list, except the one open on the chat page: a
  // task made with "+" shows right away, like a new code task does. That also
  // covers an empty task a project switch opened, and the row drops out again
  // once the user leaves the chat page or opens a sibling task.
  // Only whether this project shows on the chat page: a move between pages
  // must not re-render every other project's chat rows.
  const isActiveOnChatPage = useNavigationStore(
    (s) => isActive && s.activePage === 'chat',
  );
  // The chat open on the chat page is listed even while empty. A More page
  // over the chat page keeps it listed, so the cap splits the list the same
  // way the sidebar showed it before More opened.
  const listedEmptyEntryId = isActiveOnChatPage ? activeWorkEntryId : null;
  // The chat the sidebar treats as open: kept as a row past the cap. A More
  // page over the chat page clears the sidebar's selection (its More row is
  // the selection), so the chat behind it stops being held: past the cap it
  // is an Earlier card like the rest.
  const morePageOpen = useMorePageOpen();
  const openEmptyEntryId = morePageOpen ? null : listedEmptyEntryId;
  // CAN-1074: pinned entries lead, then the tail follows the workspace's sort
  // mode. Ordering happens before capping so a capped section (the Chats
  // section's top rows) shows the head of the chosen order. New entries are
  // prepended to the persisted manual order, so they stay visible under the
  // cap in the default manual mode too.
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
      // Best effort: the list renders ungrouped until it loads.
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
  const visibleWorkEntries = useMemo(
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
  const itemBlocks = useMemo(
    () =>
      buildSidebarItemGroupBlocks(
        visibleWorkEntries.map((entry) => ({
          rootId: entry.id,
          itemIds: [entry.id],
          pinned: entry.pinned,
          recencyMs: workEntryRecencyMs(entry),
        })),
        itemGroups,
        entrySortMode,
        openEmptyEntryId ?? undefined,
      ),
    [visibleWorkEntries, itemGroups, entrySortMode, openEmptyEntryId],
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
  // The chats the cap leaves off wait on the More page, with the archived
  // ones, behind the project's one More row. The open chat keeps a row of
  // its own past the cap, so it is neither listed there nor counted.
  const earlierChats = useMemo((): CoworkEarlierChat[] => {
    const byId = new Map(visibleWorkEntries.map((entry) => [entry.id, entry]));
    // A block past the cap that keeps a row in the sidebar (the selection, or
    // its whole group while that group is expanded) is not listed again.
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
    visibleWorkEntries,
    itemBlocks,
    cappedBlocks,
    earlierChats,
  };
}
