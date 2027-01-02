'use client';

import { useSidebarAutoDelete } from './SidebarAutoDelete';

import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import {
  CHAT_UNIT_LABEL_PLURAL,
  CLOUD_FIRST_WORKSPACE_NAME,
  isDefaultCoworkWorkspaceName,
} from '@canopy/protocol/ui-labels';
import type { RemoteControlStandaloneWorkEntryFields } from '@canopy/protocol';
import {
  Dot,
  ErrorBanner,
  MenuDivider,
  RailSectionHeader,
  MenuItem,
  MenuItemIcon,
  SidebarItemGroupEditor,
  SidebarMoreRow,
  StandaloneChatRow,
  WorkEntryRow,
  WorktreeActionMenuItems,
  ThinkingSpinner,
  type WorktreeMenuItem,
  WorkEntryRowMenuItems,
  WorkspaceSectionHeader,
  SPACE_NOTIFICATION_MENU_COPY,
  SpaceNotificationMenuStatusLine,
  isSpaceNotificationMuted,
  spaceNotificationMenuUnavailable,
  type SpaceNotificationMenuStatus,
  type SpaceNotificationMenuChoice,
  type SpaceNotificationMenuState,
  type WorkEntryRowMenuContext,
} from '@canopy/ui-shared/components';
import { ListChecks, UserGroupIcon } from '@canopy/ui-shared/icons/AppIcons';
import { LIVE_COLLABORATION_ACTION_LABEL } from '@canopy/ui-shared/lib/live-collaboration-label';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  CHATS_HEADER_SELECTOR,
  CHATS_HEADER_STUCK_ATTR,
  CHATS_ROW_ATTR,
  ChatsSelectedPinSeat,
  groupStandaloneChatsIntoWorkEntries,
  hoistedPinnedChatKey,
  HoistedPinnedChatsList,
  orderHoistedPinnedChats,
  RAIL_SECTION_HEADER_PADDING_RIGHT,
  revealOccludedChats,
  SidebarList,
  SidebarRowFrame,
  type SidebarSortMode,
  type StandaloneWorkEntryRow,
} from './sidebar';
import type { AgentExecutionHarness } from '@canopy/protocol/models';
import type {
  RemoteControlRowBackend,
  RemoteControlWorkspaceLayout,
} from '@canopy/protocol/remote-control/shell';
import { withSelectionGroupItems } from './sidebar-selection-menu-items';
import { compareWorkspaces } from './workspace-sections-model';
import { workspaceLayout } from './worktree-status';
import type { SidebarItemGroup } from '@canopy/protocol/sidebar';
import { WorktreeSortableStateContext } from './sortable-state-context';
import {
  CodeSidebarItemGroups,
  codeSidebarItemGroupRowMenu,
  type CodeSidebarItemGroupCommands,
} from './sidebar/CodeSidebarItemGroups';
import {
  buildSidebarItemGroupBlocks,
  capSidebarItemGroupBlocks,
  type SidebarItemGroupBlock,
} from './sidebar/sidebar-item-groups-model';
import { workEntryRecencyMs } from './sidebar/sidebar-ordering';
import { SidebarListMemoryContext } from './sidebar/useProjectListPagination';
import {
  standaloneChatArchiveKey,
  useStandaloneChatArchive,
  type StandaloneChatArchiveController,
} from './sidebar/use-standalone-chat-archive';
import { useSidebarHeaderRest } from '@canopy/ui-shared/lib';
import {
  SidebarSelectionRowsReporter,
  workEntryRowKey,
  workEntryRowMultiSelectProps,
  type WorkEntryMultiSelectBinding,
} from './sidebar/use-sidebar-work-entry-bulk';
import type { SidebarSelectionRow } from './sidebar/sidebar-row-selection';

export interface StandaloneChatsSidebarWorkspace {
  readonly localId?: string;
  readonly name: string;
  readonly order?: number;
  readonly type?: 'single-repo' | 'multi-repo' | 'cowork';
  readonly layout?: RemoteControlWorkspaceLayout;
  readonly backend?: RemoteControlRowBackend;
  readonly itemSortMode?: SidebarSortMode;
  readonly itemGroups?: readonly SidebarItemGroup[];
  readonly chatsHome?: true;
}

export interface StandaloneChatsSidebarChat extends RemoteControlStandaloneWorkEntryFields {
  readonly localId: string;
  readonly projectLocalId?: string;
  readonly title: string;
  readonly workEntryTitle?: string;
  readonly modelLabel?: string;
  readonly providerType?: AgentExecutionHarness;
  readonly archived?: boolean;
  readonly hasActiveChat?: boolean;
  readonly backgroundTasks?: number;
  readonly hasUnread?: boolean;
  readonly lastMessageAt?: string;
  readonly createdAt?: string;
}

export interface StandaloneChatsSidebarSnapshot {
  readonly workspaces: readonly StandaloneChatsSidebarWorkspace[];
  readonly standaloneChats: readonly StandaloneChatsSidebarChat[];
}

export interface StandaloneChatsSidebarSectionTestIds {
  readonly root?: string;
  readonly folderToggle?: string;
  readonly sectionToggle?: string;
  readonly sectionSettings?: string;
  readonly sectionMenu?: string;
  readonly sectionMenuContent?: string;
  readonly sectionShowAll?: string;
  readonly sectionCreateChat?: string;
  readonly sectionContent?: string;
  readonly chatRow?: (chatLocalId: string) => string;
  readonly workEntryRow?: (entryId: string) => string;
}

export interface StandaloneChatsSidebarRowsState {
  readonly collapsed: boolean;
  readonly workEntryMultiSelect?: WorkEntryMultiSelectBinding;
}

export interface WorkEntryNotificationHandlers {
  readonly getState: (
    workspaceLocalId: string,
    workEntryId: string,
  ) => SpaceNotificationMenuState | undefined;
  readonly onOpen: (workspaceLocalId: string, workEntryId: string) => void;
  readonly onSelect: (
    workspaceLocalId: string,
    workEntryId: string,
    choice: SpaceNotificationMenuChoice,
  ) => void;
}

function isWorkEntrySpaceMuted(
  notifications: WorkEntryNotificationHandlers | undefined,
  row: {
    readonly workEntryId: string;
    readonly targetChat: { readonly projectLocalId: string };
  },
): boolean {
  return isSpaceNotificationMuted(
    notifications?.getState(row.targetChat.projectLocalId, row.workEntryId),
  );
}

export interface StandaloneChatsSidebarSectionProps {
  readonly itemGroupCommands?: CodeSidebarItemGroupCommands;
  readonly itemGroupCommandsFor?: (
    workspaceLocalId: string,
  ) => CodeSidebarItemGroupCommands | undefined;
  readonly onWorkspaceGroupError?: (
    workspaceLocalId: string,
    error: unknown,
  ) => void;
  readonly hoistPinnedChats?: boolean;
  readonly excludePinnedChats?: boolean;
  readonly pinnedChatOrder?: readonly string[];
  readonly onReorderPinnedChats?: (order: readonly string[]) => void;
  readonly workEntryMultiSelect?: WorkEntryMultiSelectBinding;
  readonly onCreateInGroup?: (groupId: string) => void;
  readonly onGroupError?: (error: unknown) => void;
  readonly snapshot: StandaloneChatsSidebarSnapshot;
  readonly onArchiveChat?: (
    chat: StandaloneChatsSidebarChat & { readonly projectLocalId: string },
  ) => void | Promise<void>;
  readonly archiveErrorFor?: (
    chat: StandaloneChatsSidebarChat & { readonly projectLocalId: string },
  ) => string | undefined;
  readonly canArchiveChat?: (
    chat: StandaloneChatsSidebarChat & { readonly projectLocalId: string },
  ) => boolean;
  readonly workEntryNotifications?: WorkEntryNotificationHandlers;
  readonly collaborateLiveFor?: (
    workspaceLocalId: string,
  ) => ((workEntryId: string) => void) | undefined;
  readonly selectedStandaloneChatId: string | null;
  readonly onSelectChat: (localId: string) => void;
  readonly rowStatusPlacement?: 'trailing' | 'leading';
  readonly onSelectWorkspace?: () => void;
  readonly nameTogglesCollapse?: boolean;
  readonly touchTargets?: boolean;
  readonly collapsed?: boolean;
  readonly onCollapsedChange?: (collapsed: boolean) => void;
  readonly headerPresentation?: 'folder' | 'section';
  readonly testIds?: StandaloneChatsSidebarSectionTestIds;
  readonly workspace?: StandaloneChatsSidebarWorkspace;
  readonly onOpenSettings?: () => void;
  readonly onCreateChat?: () => void;
  readonly renderHeaderMenuItems?: () => ReactNode;
  readonly selectionActions?: ReactNode;
  readonly archivedNav?: ReactNode;
  readonly onEnterSelection?: () => void;
  readonly headerActionsDisabled?: boolean;
  readonly renderRows?: (state: StandaloneChatsSidebarRowsState) => ReactNode;
  readonly hasSelectedRow?: boolean;
  readonly rowsEmpty?: boolean;
  readonly onStuckChange?: (stuck: boolean) => void;
  readonly stickyHeader?: boolean;
  readonly maxEntries?: number;
}

export function standaloneChatsForWorkspace(
  snapshot: StandaloneChatsSidebarSnapshot,
  workspace: StandaloneChatsSidebarWorkspace | undefined,
): StandaloneChatsSidebarChat[] {
  const primaryCoworkWorkspace = primaryFlatWorkspace(snapshot);
  const isPrimaryCowork =
    workspace?.localId !== undefined &&
    workspace.localId === primaryCoworkWorkspace?.localId;
  return snapshot.standaloneChats.filter((chat) => {
    if (chat.archived === true) return false;
    if (!workspace?.localId) return true;
    return (
      chat.projectLocalId === workspace.localId ||
      (isPrimaryCowork && chat.projectLocalId === undefined)
    );
  });
}

export function excludePinnedStandaloneChats<
  T extends StandaloneChatsSidebarChat,
>(chats: readonly T[]): T[] {
  const pinnedEntryIds = new Set<string>();
  const pinnedChatIds = new Set<string>();
  for (const chat of chats) {
    if (chat.workEntryPinned !== true) continue;
    if (chat.workEntryId) pinnedEntryIds.add(chat.workEntryId);
    else pinnedChatIds.add(chat.localId);
  }
  if (pinnedEntryIds.size === 0 && pinnedChatIds.size === 0) {
    return [...chats];
  }
  return chats.filter((chat) =>
    chat.workEntryId
      ? !pinnedEntryIds.has(chat.workEntryId)
      : !pinnedChatIds.has(chat.localId),
  );
}

export interface HoistedPinnedStandaloneRow {
  readonly hoistedKey: string;
  readonly row: StandaloneWorkEntryRow<
    StandaloneChatsSidebarChat & { projectLocalId: string }
  >;
  readonly workspace: StandaloneChatsSidebarWorkspace;
  readonly originFolderName: string | undefined;
}

export function collectHoistedPinnedStandaloneRows(
  snapshot: StandaloneChatsSidebarSnapshot,
  chatsWorkspace: StandaloneChatsSidebarWorkspace | undefined,
  options: {
    readonly mode: SidebarSortMode;
    readonly pinnedChatOrder?: readonly string[];
    readonly openChatId?: string | null;
  },
): HoistedPinnedStandaloneRow[] {
  const flatWorkspaces: StandaloneChatsSidebarWorkspace[] = [];
  const seenIds = new Set<string>();
  if (chatsWorkspace && workspaceLayout(chatsWorkspace) === 'flat') {
    flatWorkspaces.push(chatsWorkspace);
    if (chatsWorkspace.localId) seenIds.add(chatsWorkspace.localId);
  }
  for (const candidate of snapshot.workspaces) {
    if (workspaceLayout(candidate) !== 'flat') continue;
    if (candidate.localId && seenIds.has(candidate.localId)) continue;
    if (candidate.localId) seenIds.add(candidate.localId);
    flatWorkspaces.push(candidate);
  }

  const primaryCoworkId = primaryFlatWorkspace(snapshot)?.localId;
  const chatsByWorkspaceId = new Map<string, StandaloneChatsSidebarChat[]>();
  const workspacesWithPins = new Set<string>();
  for (const chat of snapshot.standaloneChats) {
    if (chat.archived === true) continue;
    const ownerId = chat.projectLocalId ?? primaryCoworkId;
    if (!ownerId) continue;
    const list = chatsByWorkspaceId.get(ownerId);
    if (list) list.push(chat);
    else chatsByWorkspaceId.set(ownerId, [chat]);
    if (chat.workEntryPinned === true) workspacesWithPins.add(ownerId);
  }

  const collected: HoistedPinnedStandaloneRow[] = [];
  for (const flatWs of flatWorkspaces) {
    if (!flatWs.localId || !workspacesWithPins.has(flatWs.localId)) continue;
    const wsChats = chatsByWorkspaceId.get(flatWs.localId);
    if (!wsChats || wsChats.length === 0) continue;
    const rows = chatsSectionWorkEntryRows(
      wsChats,
      flatWs,
      options.openChatId ?? null,
      true,
    );
    const originFolderName =
      flatWs.localId !== chatsWorkspace?.localId ? flatWs.name : undefined;
    for (const row of rows) {
      if (!row.pinned) continue;
      collected.push({
        hoistedKey: hoistedPinnedChatKey(row.projectLocalId, row.workEntryId),
        row,
        workspace: flatWs,
        originFolderName,
      });
    }
  }

  return orderHoistedPinnedChats(collected, {
    mode: options.mode,
    pinnedChatOrder: options.pinnedChatOrder,
    getKey: (item) => item.hoistedKey,
    getRecencyMs: (item) => workEntryRecencyMs(item.row),
  });
}

export function hasHoistedPinnedStandaloneChats(
  snapshot: StandaloneChatsSidebarSnapshot,
): boolean {
  const flatIds = new Set<string>();
  let hasFlatWorkspace = false;
  for (const ws of snapshot.workspaces) {
    if (workspaceLayout(ws) !== 'flat') continue;
    hasFlatWorkspace = true;
    if (ws.localId) flatIds.add(ws.localId);
  }
  if (!hasFlatWorkspace) return false;
  return snapshot.standaloneChats.some(
    (chat) =>
      chat.archived !== true &&
      chat.workEntryPinned === true &&
      (chat.projectLocalId === undefined || flatIds.has(chat.projectLocalId)),
  );
}

function standaloneChatRowLabel(chat: StandaloneChatsSidebarChat): string {
  return chat.workEntryTitle?.trim() ? chat.workEntryTitle : chat.title;
}

function chatsSectionWorkEntryRows(
  chats: readonly StandaloneChatsSidebarChat[],
  workspace: StandaloneChatsSidebarWorkspace | undefined,
  openChatId: string | null,
  hideEmpty = true,
): StandaloneWorkEntryRow<
  StandaloneChatsSidebarChat & { projectLocalId: string }
>[] {
  return groupStandaloneChatsIntoWorkEntries(
    chats.map((chat) => ({
      ...chat,
      projectLocalId: chat.projectLocalId ?? workspace?.localId ?? '',
    })),
    {
      mode:
        workspace?.itemSortMode ??
        (workspace?.backend === 'cloud' ? 'last-updated' : 'manual'),
      ...(hideEmpty ? { hideEmptyWorkEntries: { openChatId } } : {}),
    },
  );
}

function primaryFlatWorkspace(
  snapshot: StandaloneChatsSidebarSnapshot,
): StandaloneChatsSidebarWorkspace | undefined {
  return snapshot.workspaces
    .filter((item) => workspaceLayout(item) === 'flat')
    .slice()
    .sort((first, second) =>
      compareWorkspaces(
        {
          localId: first.localId ?? '',
          name: first.name,
          order: first.order,
        },
        {
          localId: second.localId ?? '',
          name: second.name,
          order: second.order,
        },
      ),
    )[0];
}

export function StandaloneChatsSidebarSection({
  snapshot,
  selectedStandaloneChatId,
  onSelectChat,
  onSelectWorkspace,
  nameTogglesCollapse = false,
  touchTargets = false,
  rowStatusPlacement = 'trailing',
  testIds,
  workspace,
  onOpenSettings,
  onCreateChat,
  renderHeaderMenuItems,
  selectionActions,
  onEnterSelection,
  headerActionsDisabled = false,
  renderRows,
  archivedNav,
  hasSelectedRow = false,
  rowsEmpty = false,
  onStuckChange,
  stickyHeader = false,
  maxEntries,
  collapsed,
  onCollapsedChange,
  headerPresentation = 'folder',
  itemGroupCommands,
  itemGroupCommandsFor,
  onWorkspaceGroupError,
  hoistPinnedChats = false,
  excludePinnedChats = false,
  pinnedChatOrder,
  onReorderPinnedChats,
  onCreateInGroup,
  onGroupError,
  workEntryNotifications,
  collaborateLiveFor,
  workEntryMultiSelect,
  onArchiveChat,
  archiveErrorFor,
  canArchiveChat,
}: StandaloneChatsSidebarSectionProps): JSX.Element | null {
  const archiveController = useStandaloneChatArchive(onArchiveChat);
  const [localExpanded, setLocalExpanded] = useState(true);
  const expanded = collapsed === undefined ? localExpanded : !collapsed;
  const toggle = (): void => {
    const next = !expanded;
    setLocalExpanded(next);
    onCollapsedChange?.(!next);
  };
  const [hoistedGroupEditor, setHoistedGroupEditor] = useState<{
    readonly workspaceLocalId: string;
    readonly groupId: string;
    readonly itemId: string;
  } | null>(null);
  const hoistedEditorAnchorRef = useRef<HTMLElement | null>(null);
  const hoistedEditorReturnFocusRef = useRef<HTMLElement | null>(null);
  const hoistedRowElementsRef = useRef<Map<string, HTMLElement>>(new Map());
  const collapsedHoistedElementRef = useRef<{
    key: string;
    element: HTMLElement;
  } | null>(null);
  const registerHoistedElement = useCallback(
    (
      key: string,
      element: HTMLElement | null,
      previous: HTMLElement | null,
    ): void => {
      if (element !== null) {
        hoistedRowElementsRef.current.set(key, element);
      } else if (
        previous !== null &&
        hoistedRowElementsRef.current.get(key) === previous
      ) {
        hoistedRowElementsRef.current.delete(key);
      }
    },
    [],
  );
  const [stuck, setStuck] = useState(false);
  const onStuckChangeRef = useRef(onStuckChange);
  onStuckChangeRef.current = onStuckChange;
  useEffect(() => {
    onStuckChangeRef.current?.(stuck);
  }, [stuck]);
  const [menuOpen, setMenuOpen] = useState(false);
  const headerRest = useSidebarHeaderRest(!expanded, menuOpen);
  const listMemory = useContext(SidebarListMemoryContext);
  const showAllMemoryKey = `chats:${workspace?.localId ?? ''}`;
  const [showAllChats, setShowAllChats] = useState(
    () => listMemory?.get(showAllMemoryKey) === 1,
  );
  const stuckObserverRef = useRef<MutationObserver | null>(null);
  const attachHeader = useCallback((header: HTMLDivElement | null): void => {
    stuckObserverRef.current?.disconnect();
    stuckObserverRef.current = null;
    if (!header) {
      setStuck(false);
      return;
    }
    const read = (): void => {
      setStuck(header.getAttribute(CHATS_HEADER_STUCK_ATTR) === 'true');
    };
    read();
    const observer = new MutationObserver(read);
    observer.observe(header, {
      attributes: true,
      attributeFilter: [CHATS_HEADER_STUCK_ATTR],
    });
    stuckObserverRef.current = observer;
  }, []);
  const primaryCoworkWorkspace = primaryFlatWorkspace(snapshot);
  const rawActiveChats = useMemo(
    () => standaloneChatsForWorkspace(snapshot, workspace),
    [snapshot, workspace],
  );
  const isChatsSection = headerPresentation === 'section';
  const groupMode =
    workspace?.itemSortMode ??
    (workspace?.backend === 'cloud' ? 'last-updated' : 'manual');
  const hoistsAcrossFolders = isChatsSection && hoistPinnedChats && !renderRows;
  const hoistedPinnedRows = useMemo(
    () =>
      hoistsAcrossFolders
        ? collectHoistedPinnedStandaloneRows(snapshot, workspace, {
            mode: groupMode,
            pinnedChatOrder,
            openChatId: selectedStandaloneChatId,
          })
        : [],
    [
      hoistsAcrossFolders,
      snapshot,
      workspace,
      groupMode,
      pinnedChatOrder,
      selectedStandaloneChatId,
    ],
  );
  const groupPresentation =
    itemGroupCommands !== undefined || (workspace?.itemGroups?.length ?? 0) > 0;
  const allWorkEntryRows = useMemo(
    () =>
      (isChatsSection || groupPresentation) && !renderRows
        ? chatsSectionWorkEntryRows(
            rawActiveChats,
            workspace,
            selectedStandaloneChatId,
            isChatsSection,
          )
        : [],
    [
      isChatsSection,
      groupPresentation,
      renderRows,
      rawActiveChats,
      workspace,
      selectedStandaloneChatId,
    ],
  );
  const workEntryRows = useMemo(
    () =>
      hoistsAcrossFolders ||
      (!isChatsSection && excludePinnedChats && !renderRows)
        ? allWorkEntryRows.filter((row) => !row.pinned)
        : allWorkEntryRows,
    [
      hoistsAcrossFolders,
      isChatsSection,
      excludePinnedChats,
      renderRows,
      allWorkEntryRows,
    ],
  );
  const allWorkEntryRowById = useMemo(
    () => new Map(allWorkEntryRows.map((row) => [row.workEntryId, row])),
    [allWorkEntryRows],
  );
  const selectedEntryId = useMemo(
    () =>
      workEntryRows.find((row) =>
        row.chats.some((chat) => chat.localId === selectedStandaloneChatId),
      )?.workEntryId,
    [workEntryRows, selectedStandaloneChatId],
  );
  const rawBlocks = useMemo(
    () =>
      buildSidebarItemGroupBlocks(
        allWorkEntryRows.map((row) => ({
          rootId: row.workEntryId,
          itemIds: [row.workEntryId],
          pinned: row.pinned,
          recencyMs: workEntryRecencyMs(row),
        })),
        workspace?.itemGroups ?? [],
        groupMode,
        selectedEntryId,
      ),
    [allWorkEntryRows, workspace?.itemGroups, groupMode, selectedEntryId],
  );
  const workspaceById = useMemo(
    () =>
      new Map(
        snapshot.workspaces.flatMap((ws) =>
          ws.localId ? [[ws.localId, ws] as const] : [],
        ),
      ),
    [snapshot.workspaces],
  );
  const hoistedOwnerMenuDataById = useMemo(() => {
    const byOwner = new Map<
      string,
      {
        readonly ownerGroups: readonly NonNullable<
          StandaloneChatsSidebarWorkspace['itemGroups']
        >[number][];
        readonly ownerMode: SidebarSortMode;
        readonly ownerRowById: ReadonlyMap<
          string,
          StandaloneWorkEntryRow<
            StandaloneChatsSidebarChat & { projectLocalId: string }
          >
        >;
        readonly ownerBlocks: readonly SidebarItemGroupBlock[];
        readonly itemBlockById: ReadonlyMap<string, SidebarItemGroupBlock>;
      }
    >();
    if (hoistedPinnedRows.length === 0) return byOwner;

    const neededExternalOwners = new Set<string>();
    const fallbackWorkspaceByOwner = new Map<
      string,
      StandaloneChatsSidebarWorkspace
    >();
    for (const hoisted of hoistedPinnedRows) {
      const ownerId = hoisted.row.projectLocalId;
      if (!fallbackWorkspaceByOwner.has(ownerId)) {
        fallbackWorkspaceByOwner.set(
          ownerId,
          workspaceById.get(ownerId) ?? hoisted.workspace,
        );
      }
      if (ownerId !== workspace?.localId) {
        neededExternalOwners.add(ownerId);
      }
    }

    const primaryCoworkId = primaryCoworkWorkspace?.localId;
    const chatsByExternalOwner = new Map<
      string,
      StandaloneChatsSidebarChat[]
    >();
    if (neededExternalOwners.size > 0) {
      for (const chat of snapshot.standaloneChats) {
        if (chat.archived === true) continue;
        const ownerId = chat.projectLocalId ?? primaryCoworkId;
        if (!ownerId || !neededExternalOwners.has(ownerId)) continue;
        const list = chatsByExternalOwner.get(ownerId);
        if (list) list.push(chat);
        else chatsByExternalOwner.set(ownerId, [chat]);
      }
    }

    for (const [ownerId, ownerWs] of fallbackWorkspaceByOwner) {
      const ownerGroups = ownerWs.itemGroups ?? [];
      if (ownerId === workspace?.localId) {
        const itemBlockById = new Map<string, SidebarItemGroupBlock>();
        for (const candidate of rawBlocks) {
          if (candidate.kind === 'item')
            itemBlockById.set(candidate.id, candidate);
        }
        byOwner.set(ownerId, {
          ownerGroups,
          ownerMode: groupMode,
          ownerRowById: allWorkEntryRowById,
          ownerBlocks: rawBlocks,
          itemBlockById,
        });
        continue;
      }
      const ownerMode =
        ownerWs.itemSortMode ??
        (ownerWs.backend === 'cloud' ? 'last-updated' : 'manual');
      const ownerChats = chatsByExternalOwner.get(ownerId) ?? [];
      const ownerRows = chatsSectionWorkEntryRows(
        ownerChats,
        ownerWs,
        selectedStandaloneChatId,
        true,
      );
      const ownerRowById = new Map(
        ownerRows.map((row) => [row.workEntryId, row]),
      );
      const ownerBlocks = buildSidebarItemGroupBlocks(
        ownerRows.map((row) => ({
          rootId: row.workEntryId,
          itemIds: [row.workEntryId],
          pinned: row.pinned,
          recencyMs: workEntryRecencyMs(row),
        })),
        ownerGroups,
        ownerMode,
      );
      const itemBlockById = new Map<string, SidebarItemGroupBlock>();
      for (const candidate of ownerBlocks) {
        if (candidate.kind === 'item')
          itemBlockById.set(candidate.id, candidate);
      }
      byOwner.set(ownerId, {
        ownerGroups,
        ownerMode,
        ownerRowById,
        ownerBlocks,
        itemBlockById,
      });
    }
    return byOwner;
  }, [
    hoistedPinnedRows,
    workspaceById,
    workspace?.localId,
    primaryCoworkWorkspace?.localId,
    snapshot.standaloneChats,
    rawBlocks,
    groupMode,
    allWorkEntryRowById,
    selectedStandaloneChatId,
  ]);
  if (rawActiveChats.length === 0 && workspace === undefined && !renderRows) {
    return null;
  }

  const folderName =
    workspace?.name ?? primaryCoworkWorkspace?.name ?? 'Default';

  const defaultName =
    workspace?.chatsHome === true
      ? folderName.trim() === CLOUD_FIRST_WORKSPACE_NAME
      : isDefaultCoworkWorkspaceName(folderName);
  const sectionLabel = defaultName ? CHAT_UNIT_LABEL_PLURAL : folderName;
  const excludesPinnedInFolder =
    !isChatsSection && excludePinnedChats && !renderRows;
  const activeChats = excludesPinnedInFolder
    ? excludePinnedStandaloneChats(rawActiveChats)
    : rawActiveChats;
  const hoistedPinnedByKey = new Map(
    hoistedPinnedRows.map((entry) => [entry.hoistedKey, entry]),
  );
  const workEntryRowById = new Map(
    workEntryRows.map((row) => [row.workEntryId, row]),
  );
  const listedCount =
    isChatsSection || groupPresentation
      ? hoistedPinnedRows.length + workEntryRows.length
      : activeChats.length;
  const capped = maxEntries !== undefined && !showAllChats;
  const cappedChats = capped ? activeChats.slice(0, maxEntries) : activeChats;
  const cappedWorkEntryRows = capped
    ? workEntryRows.slice(0, maxEntries)
    : workEntryRows;
  const flatHiddenChatCount =
    (isChatsSection || groupPresentation
      ? workEntryRows.length
      : activeChats.length) -
    (isChatsSection || groupPresentation
      ? cappedWorkEntryRows.length
      : cappedChats.length);
  const blocks =
    hoistsAcrossFolders || excludesPinnedInFolder
      ? rawBlocks.filter(
          (block) =>
            !(block.kind === 'item' && block.units[0]?.pinned === true),
        )
      : rawBlocks;
  const cappedBlocks = capped
    ? capSidebarItemGroupBlocks(
        blocks,
        maxEntries ?? Number.MAX_SAFE_INTEGER,
        selectedEntryId,
      )
    : { visible: blocks, hidden: [] };
  const hiddenChatCount = groupPresentation
    ? cappedBlocks.hidden.reduce(
        (count, block) => count + block.units.length,
        0,
      )
    : flatHiddenChatCount;
  const selectionListId = workspace?.localId;
  const archiveBindingFor = (
    chat: StandaloneChatsSidebarChat,
  ): ChatArchiveBinding | undefined => {
    const projectLocalId = chat.projectLocalId || workspace?.localId;
    if (onArchiveChat === undefined || !projectLocalId || chat.archived) {
      return undefined;
    }
    const owned = { ...chat, projectLocalId };
    if (canArchiveChat !== undefined && !canArchiveChat(owned)) {
      return undefined;
    }
    return {
      key: standaloneChatArchiveKey(owned),
      chat: owned,
      controller: archiveController,
    };
  };
  const hoistedRowMenuFor = (
    hoisted: HoistedPinnedStandaloneRow,
  ): WorktreeMenuItem[] => {
    const ownerId = hoisted.row.projectLocalId;
    const commands =
      itemGroupCommandsFor?.(ownerId) ??
      (ownerId === workspace?.localId ? itemGroupCommands : undefined);
    if (!commands) return [];
    const ownerData = hoistedOwnerMenuDataById.get(ownerId);
    if (!ownerData) return [];
    const { ownerGroups, ownerMode, ownerRowById, ownerBlocks, itemBlockById } =
      ownerData;
    const block: SidebarItemGroupBlock = itemBlockById.get(
      hoisted.row.workEntryId,
    ) ?? {
      kind: 'item',
      id: hoisted.row.workEntryId,
      memberGroupId: ownerGroups.find((group) =>
        group.memberIds.includes(hoisted.row.workEntryId),
      )?.id,
      units: [
        {
          rootId: hoisted.row.workEntryId,
          itemIds: [hoisted.row.workEntryId],
          pinned: true,
          recencyMs: workEntryRecencyMs(hoisted.row),
        },
      ],
      visibleItemIds: [hoisted.row.workEntryId],
    };
    return codeSidebarItemGroupRowMenu(
      {
        blocks: ownerBlocks,
        groups: ownerGroups,
        mode: ownerMode,
        commands,
        unitLabel: { singular: 'work entry', plural: 'work entries' },
        canDragRow: (id): boolean => {
          const row = ownerRowById.get(id);
          return row !== undefined && row.hasWorkEntry && !row.pinned;
        },
        selectionCount: workEntryMultiSelect?.selection.count,
        isItemSelected:
          workEntryMultiSelect?.selection.active === true
            ? (id): boolean =>
                workEntryMultiSelect.selection.isSelected(
                  workEntryRowKey(ownerId, id),
                )
            : undefined,
        onError: (error): void => {
          if (onWorkspaceGroupError) onWorkspaceGroupError(ownerId, error);
          else onGroupError?.(error);
        },
        onEdit: (groupId, itemId): void => {
          const targetKey = hoistedPinnedChatKey(ownerId, itemId);
          const element = hoistedRowElementsRef.current.get(targetKey) ?? null;
          hoistedEditorAnchorRef.current = element;
          hoistedEditorReturnFocusRef.current =
            element?.querySelector<HTMLElement>(
              'button[aria-haspopup="menu"]',
            ) ?? element;
          setHoistedGroupEditor({
            workspaceLocalId: ownerId,
            groupId,
            itemId,
          });
        },
      },
      block,
      hoisted.row.workEntryId,
    );
  };
  const renderHoistedRow = (hoisted: HoistedPinnedStandaloneRow): ReactNode => (
    <ChatsSectionWorkEntryRow
      key={hoisted.hoistedKey}
      row={hoisted.row}
      originFolderName={hoisted.originFolderName}
      menu={hoistedRowMenuFor(hoisted)}
      multiSelect={workEntryMultiSelect}
      selectionListId={selectionListId}
      notifications={workEntryNotifications}
      collaborateLiveFor={collaborateLiveFor}
      selectedStandaloneChatId={selectedStandaloneChatId}
      onSelectChat={onSelectChat}
      touchTargets={touchTargets}
      testIds={testIds}
      statusPlacement={rowStatusPlacement}
      archive={archiveBindingFor(hoisted.row.targetChat)}
      archiveError={archiveErrorFor?.(hoisted.row.targetChat)}
    />
  );
  const renderGroupRow = (
    id: string,
    menu: WorktreeMenuItem[] = [],
  ): ReactNode => {
    const row = workEntryRowById.get(id);
    return row ? (
      <ChatsSectionWorkEntryRow
        row={row}
        menu={menu}
        multiSelect={workEntryMultiSelect}
        selectionListId={selectionListId}
        notifications={workEntryNotifications}
        collaborateLiveFor={collaborateLiveFor}
        selectedStandaloneChatId={selectedStandaloneChatId}
        onSelectChat={onSelectChat}
        touchTargets={touchTargets}
        testIds={testIds}
        statusPlacement={rowStatusPlacement}
        archive={archiveBindingFor(row.targetChat)}
        archiveError={archiveErrorFor?.(row.targetChat)}
      />
    ) : null;
  };
  const collapsedSelectedHoisted =
    isChatsSection && !expanded && !renderRows
      ? hoistedPinnedRows.find((entry) =>
          entry.row.chats.some(
            (chat) => chat.localId === selectedStandaloneChatId,
          ),
        )
      : undefined;
  const collapsedSelectedRow =
    isChatsSection &&
    !expanded &&
    !renderRows &&
    collapsedSelectedHoisted === undefined
      ? workEntryRows.find((row) =>
          row.chats.some((chat) => chat.localId === selectedStandaloneChatId),
        )
      : undefined;
  const listedWorkEntryRows = expanded
    ? cappedWorkEntryRows
    : collapsedSelectedRow
      ? [collapsedSelectedRow]
      : [];
  const showsCollapsedSelection =
    isChatsSection &&
    !expanded &&
    (renderRows
      ? hasSelectedRow
      : collapsedSelectedHoisted !== undefined ||
        collapsedSelectedRow !== undefined);
  const sectionEmpty = renderRows ? rowsEmpty : listedCount === 0;

  const renderedUnpinnedRows = groupPresentation
    ? expanded
      ? cappedBlocks.visible.flatMap((block) =>
          block.visibleItemIds.flatMap((id) => {
            const row = workEntryRowById.get(id);
            return row ? [row] : [];
          }),
        )
      : listedWorkEntryRows
    : isChatsSection
      ? listedWorkEntryRows
      : [];
  const renderedWorkEntryRows =
    workEntryMultiSelect === undefined ||
    selectionListId === undefined ||
    renderRows
      ? []
      : [
          ...(expanded
            ? hoistedPinnedRows.map((entry) => entry.row)
            : collapsedSelectedHoisted
              ? [collapsedSelectedHoisted.row]
              : []),
          ...renderedUnpinnedRows,
        ];
  const selectionRows: SidebarSelectionRow[] =
    selectionListId === undefined || workEntryMultiSelect === undefined
      ? []
      : renderedWorkEntryRows.map((row) => {
          const ownerId = row.projectLocalId || selectionListId;
          const ownerName =
            workspaceById.get(ownerId)?.name ?? workspace?.name ?? folderName;
          return {
            key: workEntryRowKey(ownerId, row.workEntryId),
            kind: 'work-entry',
            selectable:
              row.hasWorkEntry && workEntryMultiSelect.isSelectable(ownerId),
            label: row.title.trim() ? row.title : row.targetChat.title,
            projectName: ownerName,
            open: row.chats.some(
              (chat) => chat.localId === selectedStandaloneChatId,
            ),
          };
        });

  const activeHoistedEditorWorkspace = hoistedGroupEditor
    ? workspaceById.get(hoistedGroupEditor.workspaceLocalId)
    : undefined;
  const activeHoistedEditorCommands = hoistedGroupEditor
    ? (itemGroupCommandsFor?.(hoistedGroupEditor.workspaceLocalId) ??
      (hoistedGroupEditor.workspaceLocalId === workspace?.localId
        ? itemGroupCommands
        : undefined))
    : undefined;
  const activeHoistedEditorGroups =
    activeHoistedEditorWorkspace?.itemGroups ?? [];
  const activeHoistedEditorGroup = hoistedGroupEditor
    ? activeHoistedEditorGroups.find(
        (group) => group.id === hoistedGroupEditor.groupId,
      )
    : undefined;

  return (
    <div
      className={isChatsSection ? 'contents' : 'flex flex-col gap-1'}
      data-testid={testIds?.root}
      {...(!isChatsSection && workspace
        ? { 'data-sidebar-workspace-id': workspace.localId }
        : {})}
    >
      {isChatsSection ? (
        <RailSectionHeader
          ref={attachHeader}
          kind="chats"
          label={sectionLabel}
          touchTargets={touchTargets}
          labelSetsHeight={stickyHeader}
          empty={sectionEmpty}
          expanded={expanded}
          returnToRows={stuck}
          chevronTestId="sidebar-chats-chevron"
          toggleProps={{
            'data-testid': testIds?.sectionToggle ?? testIds?.folderToggle,
            'aria-label': stuck ? `Back to ${sectionLabel}` : undefined,
            onClick: (event): void => {
              const header = event.currentTarget.closest<HTMLElement>(
                CHATS_HEADER_SELECTOR,
              );
              if (header !== null && revealOccludedChats(header)) return;
              toggle();
              if (event.detail > 0) event.currentTarget.blur();
            },
          }}
          data-sidebar-chats-header=""
          style={
            stickyHeader
              ? { top: '1px', paddingRight: RAIL_SECTION_HEADER_PADDING_RIGHT }
              : undefined
          }
          data-sidebar-header-resting={headerRest.resting || undefined}
          onPointerEnter={headerRest.onPointerEnter}
          onPointerMove={headerRest.onPointerMove}
          onFocusCapture={headerRest.onFocusCapture}
          onKeyDownCapture={headerRest.onKeyDownCapture}
          resting={headerRest.resting}
          menuOpen={menuOpen}
          onMenuOpenChange={setMenuOpen}
          menuTestId={testIds?.sectionMenu}
          menuContentTestId={testIds?.sectionMenuContent}
          actions={selectionActions}
          renderMenuItems={
            renderHeaderMenuItems || onEnterSelection
              ? (close) => (
                  <>
                    {renderHeaderMenuItems?.()}
                    {renderHeaderMenuItems && onEnterSelection && (
                      <MenuDivider />
                    )}
                    {onEnterSelection && (
                      <MenuItem
                        onClick={() => {
                          close();
                          onEnterSelection();
                        }}
                      >
                        <MenuItemIcon>
                          <ListChecks />
                        </MenuItemIcon>
                        Select
                      </MenuItem>
                    )}
                  </>
                )
              : undefined
          }
          actionsDisabled={headerActionsDisabled}
          onCreate={onCreateChat}
          createRevealed={sectionEmpty}
          createTestId={testIds?.sectionCreateChat}
          onSettings={onOpenSettings}
          settingsTestId={testIds?.sectionSettings}
        />
      ) : (
        <div className="sidebar-workspace-sticky-header flex min-w-0 flex-1">
          <WorkspaceSectionHeader
            name={folderName}
            workspaceType="cowork"
            textScale="sidebar"
            worktreeCount={0}
            collapsed={!expanded}
            canToggleCollapse
            disableDrag
            deferHoverActions
            touchTarget={touchTargets}
            primaryButtonDataAttrs={
              testIds?.folderToggle
                ? { 'data-testid': testIds.folderToggle }
                : undefined
            }
            onToggleCollapse={toggle}
            onSelectBadge={nameTogglesCollapse ? undefined : onSelectWorkspace}
            onSelectName={nameTogglesCollapse ? undefined : onSelectWorkspace}
          />
        </div>
      )}
      {workEntryMultiSelect !== undefined &&
        selectionListId !== undefined &&
        !renderRows && (
          <SidebarSelectionRowsReporter
            listId={selectionListId}
            rows={selectionRows}
            onRowsChange={workEntryMultiSelect.onRowsChange}
          />
        )}
      {isChatsSection && stickyHeader && <ChatsSelectedPinSeat />}
      <ErrorBanner
        errorSource="standalone-chats-sidebar-section-archive-controller"
        error={archiveController.error}
        className=""
        blockMessageFromReplay
      />
      {(expanded || showsCollapsedSelection) && (
        <SidebarList
          rowGap="hairline"
          leadingHairline={isChatsSection && !sectionEmpty}
          className={isChatsSection ? 'sidebar-chats-scroll-mask' : ''}
          role={renderRows || archivedNav ? 'presentation' : undefined}
          data-testid={testIds?.sectionContent}
          {...(isChatsSection
            ? { 'data-sidebar-chats-mask': '' }
            : { 'data-sidebar-folder-content': 'cowork' })}
        >
          {renderRows ? (
            renderRows({
              collapsed: !expanded,
              workEntryMultiSelect,
            })
          ) : (
            <>
              {expanded && hoistedPinnedRows.length > 0 && (
                <HoistedPinnedChatsList
                  itemIds={hoistedPinnedRows.map((entry) => entry.hoistedKey)}
                  sortable={
                    groupMode === 'manual' &&
                    onReorderPinnedChats !== undefined &&
                    workEntryMultiSelect?.selectMode !== true &&
                    workEntryMultiSelect?.selection.active !== true
                  }
                  onReorder={onReorderPinnedChats}
                  onItemElement={registerHoistedElement}
                  renderItem={(id): ReactNode => {
                    const hoisted = hoistedPinnedByKey.get(id);
                    return hoisted ? renderHoistedRow(hoisted) : null;
                  }}
                />
              )}
              {!expanded && collapsedSelectedHoisted !== undefined && (
                <div
                  className="relative min-w-0"
                  ref={(element): void => {
                    const previous = collapsedHoistedElementRef.current;
                    if (previous) {
                      registerHoistedElement(
                        previous.key,
                        null,
                        previous.element,
                      );
                    }
                    if (element) {
                      collapsedHoistedElementRef.current = {
                        key: collapsedSelectedHoisted.hoistedKey,
                        element,
                      };
                      registerHoistedElement(
                        collapsedSelectedHoisted.hoistedKey,
                        element,
                        null,
                      );
                    } else {
                      collapsedHoistedElementRef.current = null;
                    }
                  }}
                >
                  {renderHoistedRow(collapsedSelectedHoisted)}
                </div>
              )}
              {groupPresentation && expanded ? (
                cappedBlocks.visible.length > 0 ? (
                  <div className="-ml-2 pl-2">
                    <CodeSidebarItemGroups
                      blocks={cappedBlocks.visible}
                      menuBlocks={rawBlocks}
                      dragEnabled={workEntryMultiSelect?.selectMode !== true}
                      selectedItemId={selectedEntryId}
                      groups={workspace?.itemGroups ?? []}
                      mode={groupMode}
                      commands={itemGroupCommands}
                      unitLabel={{
                        singular: 'work entry',
                        plural: 'work entries',
                      }}
                      rowGap="hairline"
                      itemGap="hairline"
                      selectionCount={workEntryMultiSelect?.selection.count}
                      isItemSelected={
                        workEntryMultiSelect?.selection.active === true &&
                        selectionListId !== undefined
                          ? (id): boolean =>
                              workEntryMultiSelect.selection.isSelected(
                                workEntryRowKey(selectionListId, id),
                              )
                          : undefined
                      }
                      renderRow={renderGroupRow}
                      renderPreview={(id) => renderGroupRow(id)}
                      onCreate={(groupId) => onCreateInGroup?.(groupId)}
                      onError={(error) => onGroupError?.(error)}
                      labelFor={(id): string | undefined => {
                        const row = workEntryRowById.get(id);
                        if (!row) return undefined;
                        return row.title.trim()
                          ? row.title
                          : row.targetChat.title;
                      }}
                      canDragRow={(id): boolean => {
                        const row = allWorkEntryRowById.get(id);
                        return (
                          row !== undefined && row.hasWorkEntry && !row.pinned
                        );
                      }}
                      renderStatus={(block) =>
                        block.units.some(
                          (unit) =>
                            workEntryRowById.get(unit.rootId)?.hasActiveChat,
                        ) ? (
                          <ThinkingSpinner tone="accent" />
                        ) : block.units.some((unit) => {
                            const row = workEntryRowById.get(unit.rootId);
                            return (
                              row?.hasUnread === true &&
                              !isWorkEntrySpaceMuted(
                                workEntryNotifications,
                                row,
                              )
                            );
                          }) ? (
                          <Dot tone="unread" label="Unread work in group" />
                        ) : null
                      }
                    />
                  </div>
                ) : null
              ) : isChatsSection ? (
                listedWorkEntryRows.map((row) => (
                  <ChatsSectionWorkEntryRow
                    key={row.key}
                    row={row}
                    multiSelect={workEntryMultiSelect}
                    selectionListId={selectionListId}
                    selectedStandaloneChatId={selectedStandaloneChatId}
                    onSelectChat={onSelectChat}
                    touchTargets={touchTargets}
                    testIds={testIds}
                    notifications={workEntryNotifications}
                    collaborateLiveFor={collaborateLiveFor}
                    statusPlacement={rowStatusPlacement}
                    archive={archiveBindingFor(row.targetChat)}
                    archiveError={archiveErrorFor?.(row.targetChat)}
                  />
                ))
              ) : (
                cappedChats.map((chat) => {
                  const selected = selectedStandaloneChatId === chat.localId;
                  const archive = archiveBindingFor(chat);
                  const projectLocalId =
                    chat.projectLocalId || workspace?.localId;
                  return (
                    <SidebarRowFrame
                      key={chat.localId}
                      data-testid={testIds?.chatRow?.(chat.localId)}
                      {...{ [CHATS_ROW_ATTR]: '' }}
                      variant="bare"
                      selected={selected}
                      density={touchTargets ? 'touch' : 'default'}
                    >
                      <StandaloneChatRow
                        title={standaloneChatRowLabel(chat)}
                        providerType={chat.providerType}
                        selected={selected}
                        onSelect={() => onSelectChat(chat.localId)}
                        dataChatId={chat.localId}
                        touchTarget={touchTargets}
                        {...(archive === undefined
                          ? {}
                          : {
                              archivingInFlight: archive.controller.isPending(
                                archive.key,
                              ),
                              onArchive: (): void =>
                                archive.controller.archive(
                                  archive.key,
                                  archive.chat,
                                ),
                            })}
                      />
                      <ErrorBanner
                        errorSource="standalone-chats-sidebar-section"
                        error={
                          projectLocalId
                            ? archiveErrorFor?.({ ...chat, projectLocalId })
                            : undefined
                        }
                        className=""
                        blockMessageFromReplay
                      />
                    </SidebarRowFrame>
                  );
                })
              )}
            </>
          )}
          {expanded &&
            !renderRows &&
            (showAllChats ||
              hiddenChatCount > 0 ||
              cappedBlocks.hidden.length > 0) && (
              <div className="mt-px">
                <SidebarMoreRow
                  expanded={showAllChats}
                  {...(archivedNav
                    ? {
                        label: `Earlier ${CHAT_UNIT_LABEL_PLURAL.toLowerCase()}`,
                      }
                    : {})}
                  onToggle={(): void => {
                    listMemory?.set(showAllMemoryKey, showAllChats ? 0 : 1);
                    setShowAllChats(!showAllChats);
                  }}
                  ariaLabel={`${
                    archivedNav
                      ? `Earlier ${CHAT_UNIT_LABEL_PLURAL.toLowerCase()}`
                      : showAllChats
                        ? 'Less'
                        : 'More'
                  }, ${
                    showAllChats
                      ? `show fewer ${CHAT_UNIT_LABEL_PLURAL.toLowerCase()}`
                      : `show all ${listedCount} ${CHAT_UNIT_LABEL_PLURAL.toLowerCase()}`
                  }`}
                  count={hiddenChatCount}
                  testId={testIds?.sectionShowAll}
                  countTestId={
                    testIds?.sectionShowAll
                      ? `${testIds.sectionShowAll}-count`
                      : undefined
                  }
                  touchTarget={touchTargets}
                />
              </div>
            )}
          {expanded && archivedNav}
        </SidebarList>
      )}
      {activeHoistedEditorCommands?.update && activeHoistedEditorGroup && (
        <SidebarItemGroupEditor
          key={activeHoistedEditorGroup.id}
          group={activeHoistedEditorGroup}
          groups={activeHoistedEditorGroups}
          anchorRef={hoistedEditorAnchorRef}
          returnFocusRef={hoistedEditorReturnFocusRef}
          onClose={(): void => setHoistedGroupEditor(null)}
          onSave={(patch) =>
            activeHoistedEditorCommands.update?.(
              activeHoistedEditorGroup.id,
              patch,
            )
          }
        />
      )}
    </div>
  );
}

interface ChatArchiveBinding {
  readonly key: string;
  readonly chat: StandaloneChatsSidebarChat & {
    readonly projectLocalId: string;
  };
  readonly controller: StandaloneChatArchiveController<
    StandaloneChatsSidebarChat & { readonly projectLocalId: string }
  >;
}

interface ChatsSectionWorkEntryRowProps {
  readonly row: StandaloneWorkEntryRow<
    StandaloneChatsSidebarChat & { projectLocalId: string }
  >;
  readonly originFolderName?: string;
  readonly selectedStandaloneChatId: string | null;
  readonly onSelectChat: (localId: string) => void;
  readonly touchTargets: boolean;
  readonly testIds: StandaloneChatsSidebarSectionTestIds | undefined;
  readonly menu?: readonly WorktreeMenuItem[];
  readonly multiSelect?: WorkEntryMultiSelectBinding;
  readonly selectionListId?: string;
  readonly notifications: WorkEntryNotificationHandlers | undefined;
  readonly collaborateLiveFor?: StandaloneChatsSidebarSectionProps['collaborateLiveFor'];
  readonly statusPlacement: 'trailing' | 'leading';
  readonly archive?: ChatArchiveBinding;
  readonly archiveError?: string;
}

function WorkEntryNotificationMenuItems({
  menu,
  workspaceLocalId,
  workEntryId,
  notifications,
}: {
  readonly menu: WorkEntryRowMenuContext;
  readonly workspaceLocalId: string;
  readonly workEntryId: string;
  readonly notifications: WorkEntryNotificationHandlers;
}): JSX.Element | null {
  const onOpenRef = useRef(notifications.onOpen);
  onOpenRef.current = notifications.onOpen;
  useEffect(() => {
    onOpenRef.current(workspaceLocalId, workEntryId);
  }, [workspaceLocalId, workEntryId]);
  const state = notifications.getState(workspaceLocalId, workEntryId);
  if (!state) return null;
  return (
    <WorkEntryRowMenuItems
      menu={menu}
      notifications={state}
      onNotificationChoice={(choice): void =>
        notifications.onSelect(workspaceLocalId, workEntryId, choice)
      }
    />
  );
}

function ChatsSectionWorkEntryRow({
  row,
  originFolderName,
  selectedStandaloneChatId,
  onSelectChat,
  touchTargets,
  testIds,
  menu = [],
  multiSelect: multiSelectProp,
  selectionListId,
  notifications,
  collaborateLiveFor,
  statusPlacement,
  archive,
  archiveError,
}: ChatsSectionWorkEntryRowProps): JSX.Element {
  const drag = useContext(WorktreeSortableStateContext);
  const selectedChat =
    selectedStandaloneChatId === null
      ? undefined
      : row.chats.find((chat) => chat.localId === selectedStandaloneChatId);
  const selected = selectedChat !== undefined;
  const hasUnread =
    !isWorkEntrySpaceMuted(notifications, row) &&
    row.unreadChats.some((chat) => chat.localId !== selectedStandaloneChatId);
  const title = row.title.trim() ? row.title : row.targetChat.title;
  const workspaceLocalId = row.projectLocalId || row.targetChat.projectLocalId;
  const notificationState = notifications?.getState(
    workspaceLocalId,
    row.workEntryId,
  );
  const notificationsUnavailable =
    notificationState !== undefined &&
    spaceNotificationMenuUnavailable(notificationState);
  const rowTestId =
    testIds?.workEntryRow?.(row.workEntryId) ??
    `remote-control-chats-work-entry-${row.workEntryId}`;
  const multiSelect =
    selectionListId === undefined ? undefined : multiSelectProp;
  const selectionKey = workEntryRowKey(
    workspaceLocalId || selectionListId || '',
    row.workEntryId,
  );
  const selectable =
    multiSelect !== undefined &&
    selectionListId !== undefined &&
    row.hasWorkEntry &&
    multiSelect.isSelectable(workspaceLocalId || selectionListId);
  const selectionMenu =
    multiSelect === undefined
      ? undefined
      : multiSelect.menuItemsFor(selectionKey, {
          bulkPin: `${rowTestId}-bulk-pin`,
          bulkArchive: `${rowTestId}-bulk-archive`,
          bulkDelete: `${rowTestId}-bulk-delete`,
        });
  const replaces = selectionMenu?.replacesMenu === true;
  const autoDelete = useSidebarAutoDelete({
    workspaceId: workspaceLocalId,
    targetId: row.workEntryId,
    name: title,
  });
  const disarmItem: WorktreeMenuItem | undefined =
    autoDelete.autoDelete && autoDelete.onAutoDeleteDisarm
      ? {
          key: 'auto-delete-disarm',
          icon: null,
          label:
            autoDelete.autoDelete.mode === 'archive'
              ? 'Turn off auto-archive'
              : 'Turn off auto-delete',
          onSelect: autoDelete.onAutoDeleteDisarm,
        }
      : undefined;
  const collaborateLive =
    row.hasWorkEntry && workspaceLocalId
      ? collaborateLiveFor?.(workspaceLocalId)
      : undefined;
  const collaborateItem: WorktreeMenuItem | undefined =
    collaborateLive === undefined
      ? undefined
      : {
          key: 'live-share',
          label: LIVE_COLLABORATION_ACTION_LABEL,
          icon: <UserGroupIcon />,
          onSelect: (): void => collaborateLive(row.workEntryId),
          testId: `${rowTestId}-collaborate-live`,
        };
  const removalIndex = menu.findIndex(
    (item) => item.key === 'archive' || item.key === 'delete',
  );
  const insertionIndex = removalIndex < 0 ? menu.length : removalIndex;
  const inserted: WorktreeMenuItem[] = [];
  if (collaborateItem) inserted.push(collaborateItem);
  if (disarmItem) inserted.push(disarmItem);
  const rowMenu = replaces
    ? []
    : inserted.length === 0
      ? menu
      : [
          ...menu.slice(0, insertionIndex),
          ...inserted,
          ...menu.slice(insertionIndex),
        ];
  const mountsNotifications =
    !replaces && notifications !== undefined && notificationState !== undefined;
  const showsNotifications = mountsNotifications && !notificationsUnavailable;
  const selectionSource = replaces
    ? withSelectionGroupItems(selectionMenu?.items ?? [], menu)
    : (selectionMenu?.items ?? []);
  const selectionItems = selectionSource.map((item, index) =>
    index === 0 && rowMenu.length === 0 && !showsNotifications
      ? { ...item, separatorBefore: false }
      : item,
  );
  const archiving = archive?.controller.isPending(archive.key) === true;
  const removing = multiSelect?.isRemoving(selectionKey) === true || archiving;
  const showsArchive = !replaces && archive !== undefined;
  const offersSelectItem =
    !replaces && selectable && multiSelect?.onSelectItem !== undefined;
  const hasOtherRows =
    rowMenu.length > 0 ||
    offersSelectItem ||
    selectionItems.length > 0 ||
    showsArchive;
  const unavailableStatus: SpaceNotificationMenuStatus | undefined =
    mountsNotifications &&
    notificationsUnavailable &&
    !hasOtherRows &&
    notificationState !== undefined
      ? {
          tone: 'failure',
          text:
            notificationState.failure ??
            SPACE_NOTIFICATION_MENU_COPY.loadFailed,
        }
      : undefined;
  const hasMenu =
    hasOtherRows || showsNotifications || unavailableStatus !== undefined;
  const creatorSlot =
    originFolderName !== undefined && originFolderName.trim().length > 0 ? (
      <span
        className={`${REPLAY_MASK_CLASS} max-w-24 truncate text-2xs fg-quaternary`}
        data-testid={`${rowTestId}-origin-folder`}
      >
        {originFolderName}
      </span>
    ) : undefined;
  return (
    <SidebarRowFrame
      data-testid={testIds?.chatRow?.(row.targetChat.localId)}
      {...{ [CHATS_ROW_ATTR]: '' }}
      variant="bare"
      selected={selected}
      density={touchTargets ? 'touch' : 'default'}
    >
      <WorkEntryRow
        {...autoDelete}
        drag={
          drag
            ? {
                attributes: drag.attributes,
                onPointerDown: (event): void => {
                  drag.listeners?.onPointerDown?.(event);
                },
                isDragging: drag.isDragging,
              }
            : undefined
        }
        title={title}
        testId={rowTestId}
        entryId={row.workEntryId}
        creatorSlot={creatorSlot}
        multiSelect={
          multiSelect === undefined
            ? undefined
            : workEntryRowMultiSelectProps(
                multiSelect,
                selectionListId ?? workspaceLocalId,
                selectionKey,
                selectable,
              )
        }
        removing={removing}
        hoverActions={archive === undefined ? 'classic' : 'compact'}
        onArchive={
          archive === undefined
            ? undefined
            : (): void => archive.controller.archive(archive.key, archive.chat)
        }
        archiveDisabledReason={removing ? 'Removing…' : undefined}
        status={row.status}
        statusPlacement={statusPlacement}
        selected={selected}
        working={row.hasActiveChat}
        backgroundTasks={row.backgroundTasks}
        hasUnread={hasUnread}
        pinnedToTop={row.pinned}
        disableSelectedPin
        touchTarget={touchTargets}
        onOpen={(): void => {
          if (removing) return;
          onSelectChat((selectedChat ?? row.targetChat).localId);
        }}
        renderMenuItems={
          hasMenu && !removing
            ? (menuContext): ReactNode => (
                <>
                  {rowMenu.length > 0 && (
                    <WorktreeActionMenuItems
                      items={rowMenu}
                      onSelect={(item) => {
                        if (item.role !== 'menuitemradio') menuContext.close();
                        item.onSelect?.();
                      }}
                    />
                  )}
                  {mountsNotifications && notifications !== undefined && (
                    <WorkEntryNotificationMenuItems
                      menu={menuContext}
                      workspaceLocalId={workspaceLocalId}
                      workEntryId={row.workEntryId}
                      notifications={notifications}
                    />
                  )}
                  {unavailableStatus !== undefined && (
                    <SpaceNotificationMenuStatusLine
                      status={unavailableStatus}
                    />
                  )}
                  {offersSelectItem && !mountsNotifications && (
                    <WorkEntryRowMenuItems menu={menuContext} />
                  )}
                  {selectionItems.length > 0 && (
                    <WorktreeActionMenuItems
                      items={selectionItems}
                      onSelect={(item) => {
                        if (item.role !== 'menuitemradio') menuContext.close();
                        item.onSelect?.();
                      }}
                    />
                  )}
                  {showsArchive && (
                    <>
                      {(rowMenu.length > 0 ||
                        showsNotifications ||
                        selectionItems.length > 0) && <MenuDivider />}
                      <WorkEntryRowMenuItems
                        menu={menuContext}
                        archiveTitle="Archive this entry and all of its chats"
                        removalDisabledReason={
                          removing ? 'Removing…' : undefined
                        }
                        onArchive={(): void =>
                          archive.controller.archive(archive.key, archive.chat)
                        }
                      />
                    </>
                  )}
                </>
              )
            : undefined
        }
        menuLabel={hasMenu ? title : undefined}
      />
      <ErrorBanner
        errorSource="chats-section-work-entry-row-archive"
        error={archiveError}
        className=""
        blockMessageFromReplay
      />
    </SidebarRowFrame>
  );
}
