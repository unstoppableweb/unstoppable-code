import { Button, ControlButton, MoreRow } from '@canopy/ui-shared/components';
import { MessagingChannelMark } from '@canopy/ui-app/settings/messaging/MessagingChannelMark';
import {
  SidebarDropLine,
  SidebarWorkspaceFrame,
  SidebarCoworkHeader,
  SidebarGroupStrip,
} from '@canopy/ui-shared/components';
import { WorkspaceIconSlot } from '@canopy/ui-shared/components';
import { Surface } from '@canopy/ui-shared/components';
import { useSidebarAutoDelete } from '@canopy/ui-app';
import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type JSX,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import type {
  CoworkSidebarItem,
  CoworkWorkEntryMeta,
  SidebarSortMode,
  StandaloneChatMeta,
} from '@canopy/desktop-shared/types';
import {
  canDragSidebarRow,
  orderWorkEntryRows,
  resolveSidebarSortMode,
} from '@/lib/sidebar-ordering';
import { SidebarSortMenuItems } from './SidebarSortMenuItems';
import { coworkProjectMenuItems } from './cowork-project-menu-items';
import { CHAT_UNIT_LABEL, CHAT_UNIT_LABEL_PLURAL } from '@canopy/protocol';
import { resolveArchiveRetentionDays } from '@canopy/desktop-shared/lib/archive-retention';
import {
  MoreHorizontalIcon,
  PlusMediumIcon,
  SettingsIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import {
  Dot,
  RenameDialog,
  ChatPreviewPopover,
  ActionMenuItems,
  ActionMenuRowStyle,
  Menu,
  MenuPointAnchor,
  RailIconButton,
  SidebarFadePresence,
  SidebarPinnedBadge,
  WorkEntryRow,
  WorkEntryRowMenuItems,
  workEntryRowTestId,
  WorkspaceIconDisclosureSwap,
  type ChatPreviewRow,
  type WorkEntryRowDragBinding,
  type WorkEntryRowMenuItemsProps,
  type WorkEntryRowMenuRenderProps,
  WorktreeActionMenuItems,
  SidebarItemGroupEditor,
  SidebarItemGroupHeader,
  sidebarItemGroupColor,
  type WorktreeMenuItem,
  LoadingSpinner,
  AgentStateGlyph,
  isSpaceNotificationMuted,
} from '@canopy/ui-shared/components';
import { useBackgroundTaskCounts } from '@/hooks/useBackgroundTaskCounts';
import {
  sidebarItemGroupScopeKey,
  useSidebarItemGroupsStore,
  observeCoworkSidebarEntries,
} from '@/stores/sidebarItemGroupsStore';
import { desktopSidebarSectionsStore } from '@/stores/sidebarSectionsStore';
import {
  spaceNotificationMenuStateFor,
  useSpaceNotificationStore,
  type SpaceNotificationStore,
} from '@/stores/spaceNotificationStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { ProjectIcon } from '../shared/ProjectIcon';
import { useCoworkChatListSettingsStore } from '@/stores/coworkEarlierChatsStore';
import { useCoworkChatList } from './useCoworkChatList';
import {
  EMPTY_HOISTED_PINNED_CHATS,
  type HoistedDesktopPinnedChat,
} from './useHoistedPinnedChats';
import {
  getChatTabAgentResponsePreview,
  useChatStore,
} from '@/stores/chatStore';
import { useChatSidebarStore } from '@/stores/chatSidebarStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import {
  endChatIntent,
  noteChatIntent,
  type ChatPrefetchTarget,
} from '@/stores/chat/chat-prefetch';
import { useSelectedCoworkEntryId } from './useSelectedCoworkEntryId';
import {
  EMPTY_ARCHIVED_CONTAINERS,
  EMPTY_PENDING_ARCHIVED_CONTAINERS,
  useArchivedContainersStore,
} from '@/stores/archivedContainersStore';
import { openCoworkWorkEntryOnClick } from '@/lib/openCoworkWorkEntryFromSidebar';
import { openNewCoworkTaskFromSidebar } from '@/lib/openNewCoworkTaskFromSidebar';
import { useNavigationStore } from '@/stores/navigationStore';
import { useGitHubStore } from '@/stores/githubStore';
import { withSelectionGroupItems } from '@canopy/ui-app';
import {
  DEFAULT_MENU_ROW_STYLE,
  MenuRowStyleProvider,
  QUIET_MENU_ROW_STYLE,
  useContextMenuPlacement,
} from '@canopy/ui-shared';
import { openArchivedOverviewSurface } from '@/lib/archivedContainerNavigation';
import {
  ARCHIVE_TOOLTIP,
  deleteRetentionTooltip,
  type WorkEntryRemovalMode,
} from '@canopy/ui-app/sidebar';
import { WorkEntryRemovalConfirmDialog } from '../standalone-chat/WorkEntryRemovalConfirmDialog';
import { useWorkEntryRemovalConfirmation } from './useWorkEntryRemovalConfirmation';
import {
  buildSidebarItemGroupBlocks,
  codeSidebarItemGroupRowMenu,
  hoistedPinnedChatKey,
  HoistedPinnedChatsList,
  scheduleStickyCollapseScrollAdjust,
  SidebarNoneFoundRow,
  CodeSidebarItemGroups,
  WorktreeSortableStateContext,
  workEntryRecencyMs,
  type CodeSidebarItemGroupCommands,
  type SidebarItemGroupBlock,
  SidebarSelectionRowsReporter,
  workEntryRowKey,
  workEntryRowMultiSelectProps,
  type SidebarSelectionRow,
  type WorkEntryMultiSelectBinding,
} from '@canopy/ui-app/sidebar';
import { useStickyWorkspaceSlotHost } from '@canopy/ui-app/sidebar';
import {
  findChatsSelectedPinHosts,
  findSelectedPinHosts,
  sameSelectedPinHosts,
  type ChatsSelectedPinHosts,
  type SelectedPinHosts,
  type SelectedPinSeat,
} from '@canopy/ui-app/sidebar';
import { useCloudConnectGateStore } from '@/stores/cloudConnectGateStore';
import { openImportSessionModal } from '@/stores/importSessionModalStore';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { POSTHOG_REPLAY_MASK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { DesktopBotsProjectUnpinMenuItems } from '@/components/bots/DesktopBotsProjectUnpinMenuItems';
import { DesktopBotCreatorMark } from '@/components/bots/DesktopBotCreatorMark';
import { useBotHeldRow } from '@canopy/ui-app/bots';
import {
  liveShareProjectEligible,
  openLiveShareDialog,
} from '@/live-share/live-share-dialog-store';
import { useLiveShareOwnerAvailable } from '@/live-share/useLiveShareOwnerAvailable';

const EMPTY_LEGACY_ARCHIVED: StandaloneChatMeta[] = [];
const NO_MUTED_ENTRIES: ReadonlySet<string> = new Set();

/**
 * Whether a Work Entry's acknowledged notification choice is Mute. A muted
 * entry hides its blue unread dot, on its row and in its group's rollup, while
 * its chats keep their unread state (CAN-4378).
 */
function isWorkEntrySpaceMuted(
  state: Pick<SpaceNotificationStore, 'snapshot' | 'progress'>,
  workspaceId: string,
  entryId: string,
): boolean {
  return isSpaceNotificationMuted(
    spaceNotificationMenuStateFor(state, {
      projectId: workspaceId,
      worktreeId: entryId,
    }),
  );
}

/** Collapsed groups retain the live status of every member, including hidden rows. */
function CoworkGroupStatus({
  workspaceId,
  entries,
}: {
  workspaceId: string;
  entries: readonly CoworkWorkEntryMeta[];
}): JSX.Element | null {
  const streaming = useChatStore((state) =>
    entries.some((entry) => {
      const live = state.worktreeChats[`${workspaceId}/${entry.id}`];
      return live
        ? live.tabs.some(
            (tab) => tab.status === 'streaming' && !tab.pendingPlanExit,
          )
        : entry.hasActiveChat === true;
    }),
  );
  const backgroundCounts = useBackgroundTaskCounts(
    workspaceId,
    entries.map((entry) => entry.id),
  );
  const backgroundTasks = entries.reduce(
    (total, entry) => total + (backgroundCounts[entry.id] ?? 0),
    0,
  );
  // Scalar selector: the muted members' ids, joined, so an unrelated save
  // does not re-render the group.
  const mutedEntryIds = useSpaceNotificationStore((state) =>
    entries
      .filter((entry) => isWorkEntrySpaceMuted(state, workspaceId, entry.id))
      .map((entry) => entry.id)
      .join('\n'),
  );
  const mutedEntries = useMemo(
    () =>
      mutedEntryIds === ''
        ? NO_MUTED_ENTRIES
        : new Set(mutedEntryIds.split('\n')),
    [mutedEntryIds],
  );
  const unread = useChatStore((state) =>
    entries.some((entry) => {
      if (mutedEntries.has(entry.id)) return false;
      const live = state.worktreeChats[`${workspaceId}/${entry.id}`];
      return live?.tabs.length
        ? live.tabs.some((tab) => tab.unread === true)
        : (entry.unreadChats?.length ?? 0) > 0;
    }),
  );
  if (streaming)
    return (
      <span aria-label="Active work in group">
        <LoadingSpinner sizePx={14} decorative />
      </span>
    );
  // Unread outranks background work: a long-running server would hide it.
  if (unread) return <Dot tone="unread" label="Unread work in group" />;
  return backgroundTasks > 0 ? (
    <AgentStateGlyph state="background" backgroundTasks={backgroundTasks} />
  ) : null;
}

/**
 * Snapshot the unread chats behind a work entry's blue badge into popover
 * preview rows. Read non-reactively on hover: live tab state when the entry's
 * chats are hydrated in the chat store, else the list-derived
 * `entry.unreadChats` refs (which carry title/provider/preview main-side).
 */
export function buildWorkEntryUnreadRows(
  entryKey: string,
  entry: CoworkWorkEntryMeta,
): ChatPreviewRow[] {
  const worktreeChat = useChatStore.getState().worktreeChats[entryKey];
  if (worktreeChat && worktreeChat.tabs.length > 0) {
    return worktreeChat.tabs
      .filter((tab) => tab.unread === true)
      .map((tab) => {
        const trimmedTitle = tab.title?.trim();
        return {
          chatId: tab.id,
          title:
            trimmedTitle && trimmedTitle.length > 0
              ? trimmedTitle
              : `New ${CHAT_UNIT_LABEL}`,
          providerType: tab.providerType,
          preview: getChatTabAgentResponsePreview(tab),
          ...(tab.unreadMarkedManually === true ? { markedUnread: true } : {}),
        };
      });
  }
  return (entry.unreadChats ?? []).map((ref) => {
    const trimmedTitle = ref.title?.trim();
    return {
      chatId: ref.chatId,
      title:
        trimmedTitle && trimmedTitle.length > 0
          ? trimmedTitle
          : `New ${CHAT_UNIT_LABEL}`,
      providerType: ref.providerType,
      preview: ref.preview,
      ...(ref.markedUnread === true ? { markedUnread: true } : {}),
    };
  });
}

interface SidebarWorkEntryRowProps {
  groupMenu?: readonly WorktreeMenuItem[];
  membershipDragEnabled?: boolean;
  originFolderName?: string;
  selectionListId?: string;
  /** Owning cowork workspace id — keys the entry's chats in the chat store. */
  workspaceId: string;
  entry: CoworkWorkEntryMeta;
  onSelect: (entryId: string) => void;
  onRename: (entryId: string, title: string | null) => void;
  /**
   * Remove the entry into the workspace's retained containers: `delete`
   * keeps it for the retention window, `archive` keeps it until deleted.
   */
  /** Settles once the removal finished or failed (failures are swallowed). */
  onDelete: (
    entryId: string,
    options: { mode: WorkEntryRemovalMode },
  ) => Promise<void>;
  /**
   * Toggles the entry's user-driven completion flag. Cowork has no PR-merge
   * signal, so this is the only "finished" marker an entry carries.
   */
  onSetStatus: (entryId: string, status: 'active' | 'done') => void;
  /** Pins/unpins the entry to the top of its workspace section (CAN-1074). */
  onSetPinned?: (entryId: string, pinned: boolean) => void;
  /**
   * Opens live collaboration's owner dialog for the entry (CAN-10742).
   * Supplied only while this window may share live.
   */
  onCollaborateLive?: (entryId: string) => void;
  /**
   * Owning workspace's ordering mode. Drives whether an unpinned row may be
   * dragged; pinned rows stay draggable in either mode.
   */
  sortMode?: SidebarSortMode;
  deleting: boolean;
  /**
   * Effective deletion-retention window (via `resolveArchiveRetentionDays`):
   * how long a deleted entry is kept before it is removed. Drives the Delete
   * tooltip and confirmation copy.
   */
  effectiveRetentionDays: number;
  /**
   * Renders this row as a pinned selected-item copy (sticky band / bottom
   * pin surface). The copy never registers with a sortable context, suffixes
   * its automation ids, and never carries the selected-item measurement mark.
   */
  pinnedSurface?: 'pin-top' | 'pin-bottom';
  /** Disable sticky copies for the grouped top-level Chats surface. */
  disableSelectedPin?: boolean;
  /**
   * Where the sticky selected-item pin seats this row's copy. Omitted for a
   * project row (below the Projects band, under its workspace header); the
   * header-less Chats row seats under the sticky Chats header instead, since
   * the Projects band sits below that header (see sticky-selected-item.ts).
   */
  selectedPinSeat?: SelectedPinSeat;
  /**
   * The rail's bulk selection (CAN-3975); absent where the host wired no
   * Work Entry removal. A pinned copy never takes it.
   */
  workEntryMultiSelect?: WorkEntryMultiSelectBinding;
}

interface SidebarWorkEntryUnreadPreviewProps {
  anchorRect: DOMRect;
  /** Reads the rows once, when the preview opens. */
  readRows: () => ChatPreviewRow[];
}

/**
 * The unread-chats popover behind a Work Entry's blue dot. It mounts when the
 * dot is hovered or focused and unmounts when the pointer leaves the row, so
 * its rows are a snapshot taken on activation (never a subscription) and the
 * row does not re-render on streaming chat updates.
 */
function SidebarWorkEntryUnreadPreview({
  anchorRect,
  readRows,
}: SidebarWorkEntryUnreadPreviewProps): JSX.Element {
  // Read once on mount: a background list refresh that replaces the entry
  // must not rewrite the preview under the pointer.
  const [rows] = useState(readRows);
  return (
    <ChatPreviewPopover
      anchorRect={anchorRect}
      rows={rows}
      heading={`Unread ${CHAT_UNIT_LABEL_PLURAL}`}
    />
  );
}

/**
 * A Work Entry's menu surface: the shared `Menu` under the ••• button
 * or, for a right-click, at the pointer. A pointer open leaves focus on the
 * trigger, as every desktop row menu does; a keyboard open (Context Menu or
 * Shift+F10) focuses the first item so the arrow keys and Enter operate it.
 */
function SidebarWorkEntryMenuSurface({
  menu,
  children,
}: {
  menu: WorkEntryRowMenuRenderProps;
  children: ReactNode;
}): JSX.Element {
  const pointAnchorRef = useRef<HTMLSpanElement>(null);
  // Early access: quieter rows (small text, tertiary icons).
  const contextMenuPlacement = useContextMenuPlacement();
  const point = menu.anchorPoint;
  return (
    <>
      {menu.open && point !== null ? (
        <MenuPointAnchor
          ref={pointAnchorRef}
          x={point.x}
          y={point.y}
          ownerDocument={menu.anchorRef.current?.ownerDocument ?? document}
        />
      ) : null}
      <Menu
        open={menu.open}
        onOpenChange={(open): void => {
          if (!open) menu.close();
        }}
        anchorRef={point !== null ? pointAnchorRef : menu.anchorRef}
        {...(point !== null
          ? { anchorPoint: point, closeOnWindowChange: true }
          : {})}
        returnFocusRef={menu.returnFocusRef}
        placement="bottom-left"
        interaction="menu"
        // Keyboard opens take focus so arrow keys and Enter operate the menu;
        // pointer opens leave focus where it was.
        focusOnOpen={menu.openedFromKeyboard}
        motion="none"
        // Sized to the widest label instead of a fixed w-40, which wrapped
        // longer actions onto a second line inside the fixed-height rows. w-40 stays as the floor.
        className="sidebar-instant-interactions w-45"
        data-testid={menu.popoverTestId}
      >
        <MenuRowStyleProvider
          value={
            contextMenuPlacement === 'cursor'
              ? QUIET_MENU_ROW_STYLE
              : DEFAULT_MENU_ROW_STYLE
          }
        >
          {children}
        </MenuRowStyleProvider>
      </Menu>
    </>
  );
}

/**
 * The Work Entry menu rows plus this entry's notification choices
 * (CAN-3615). Mounted only while the menu is open, so the store subscription
 * and the refresh on open cost nothing for closed rows.
 */
function SidebarWorkEntryMenuItems({
  workspaceId,
  entryId,
  ...props
}: WorkEntryRowMenuItemsProps & {
  workspaceId: string;
  entryId: string;
}): JSX.Element {
  const snapshot = useSpaceNotificationStore((s) => s.snapshot);
  const progress = useSpaceNotificationStore((s) => s.progress);
  // Signed-out and guest sessions have no saved choices to show or change.
  const enabled = snapshot.accountKey !== null;
  const scope = useMemo(
    () => ({ projectId: workspaceId, worktreeId: entryId }),
    [workspaceId, entryId],
  );
  useEffect(() => {
    if (enabled) void useSpaceNotificationStore.getState().refresh(scope);
  }, [enabled, scope]);
  const notifications = useMemo(
    () =>
      enabled
        ? spaceNotificationMenuStateFor({ snapshot, progress }, scope)
        : undefined,
    [enabled, snapshot, progress, scope],
  );
  return (
    <WorkEntryRowMenuItems
      {...props}
      notifications={notifications}
      onNotificationChoice={
        enabled
          ? (choice): void => {
              void useSpaceNotificationStore
                .getState()
                .setChoice(scope, choice);
            }
          : undefined
      }
    />
  );
}

/**
 * One Work Entry row, rendered by the shared `WorkEntryRow` (CAN-3053). This
 * host owns everything the shared row cannot: the store-derived status, the
 * sortable binding, the menu commands and the rename and removal
 * dialogs. The menu surface (`SidebarWorkEntryMenuSurface`) leaves focus on
 * the ••• trigger like every other desktop row menu.
 */
function SidebarWorkEntryRowContent({
  workspaceId,
  entry,
  onSelect,
  onRename,
  onDelete,
  onSetStatus,
  onSetPinned,
  onCollaborateLive,
  deleting,
  effectiveRetentionDays,
  pinnedSurface,
  disableSelectedPin,
  selectedPinSeat,
  groupMenu,
  sortMode,
  membershipDragEnabled,
  originFolderName,
  selectionListId,
  workEntryMultiSelect,
}: SidebarWorkEntryRowProps): JSX.Element {
  const autoDelete = useSidebarAutoDelete({
    workspaceId,
    targetId: entry.id,
    name: entry.title,
  });
  // The one answer the workspace row and the Chats section also read, so a
  // docked Bot page or a More page in front leaves no entry row selected.
  const selected = useSelectedCoworkEntryId(workspaceId) === entry.id;
  const isPinnedCopy = pinnedSurface !== undefined;
  const rowTestId = `sidebar-work-entry-${entry.id}`;
  const selectionBinding = isPinnedCopy ? undefined : workEntryMultiSelect;
  const selectionKey = workEntryRowKey(workspaceId, entry.id);
  const batchRemoving = selectionBinding?.isRemoving(selectionKey) === true;
  const multiSelect = useMemo(
    () =>
      selectionBinding === undefined
        ? undefined
        : workEntryRowMultiSelectProps(
            selectionBinding,
            selectionListId ?? workspaceId,
            selectionKey,
            selectionBinding.isSelectable(workspaceId) && !deleting,
          ),
    [selectionBinding, selectionListId, workspaceId, selectionKey, deleting],
  );
  // Early access moves the row's status to a leading dot and shows its
  // last-activity age on the right: the watermark the Last updated sort uses.
  const earlyAccess = useLabsExperimentEnabled('sidebar');
  const deleteTitle = deleteRetentionTooltip(effectiveRetentionDays);
  const [renaming, setRenaming] = useState(false);
  const {
    removalDisabledReason,
    confirmingRemoval,
    begin: beginRemovalConfirmation,
    cancel: cancelRemovalConfirmation,
    confirm: handleConfirmRemoval,
    busy: removalBusy,
    blockedReason: removalBlockedNow,
    confirmDisabled: isRecheckingRemoval,
  } = useWorkEntryRemovalConfirmation({
    workspaceId,
    entryId: entry.id,
    deleting,
    onDelete,
  });

  const entryKey = `${workspaceId}/${entry.id}`;
  // Live tab state wins for entries hydrated in the chat store (visited this
  // session): streaming flips instantly and unread clears the moment the
  // chat is viewed. Unhydrated entries fall back to the list-derived meta,
  // refreshed by the main-side write nudge.
  const liveStreaming = useChatSidebarStore((s) => {
    const worktreeChat = s.worktrees[entryKey];
    if (!worktreeChat) return undefined;
    return worktreeChat.tabs.some(
      (tab) => tab.status === 'streaming' && !tab.pendingPlanExit,
    );
  });
  const liveUnread = useChatSidebarStore((s) => {
    const worktreeChat = s.worktrees[entryKey];
    if (!worktreeChat || worktreeChat.tabs.length === 0) return undefined;
    return worktreeChat.tabs.some((tab) => tab.unread === true);
  });
  // An unanswered interactive agent question (ask-user prompt) is
  // user-actionable, so it outranks the unread dot with the same orange dot
  // code worktree rows use. Cowork chats key as `(workspaceId, workEntryId)`,
  // so the question's worktreeId slot holds the entry id.
  // An open approval card blocks the chat the same way, so it shows the
  // same orange dot (and no spinner).
  const hasPendingQuestion = useChatSidebarStore(
    (s) =>
      Object.values(s.pendingQuestions).some(
        (q) =>
          q.answeredAt === undefined &&
          q.projectId === workspaceId &&
          q.worktreeId === entry.id,
      ) || s.badgeKeys.toolApproval.split(',').includes(entryKey),
  );
  // A running turn draws the Working spinner; delegates and provider tasks
  // alone draw the background one (turn-state D15).
  const isThinking = liveStreaming ?? entry.hasActiveChat ?? false;
  const backgroundTasks =
    useBackgroundTaskCounts(workspaceId, [entry.id])[entry.id] ?? 0;
  const spaceMuted = useSpaceNotificationStore((state) =>
    isWorkEntrySpaceMuted(state, workspaceId, entry.id),
  );
  const hasUnread =
    !spaceMuted && (liveUnread ?? (entry.unreadChats?.length ?? 0) > 0);
  const isDone = entry.status === 'done';

  const groupedDrag = useContext(WorktreeSortableStateContext);
  const drag = useMemo((): WorkEntryRowDragBinding | undefined => {
    if (
      !groupedDrag ||
      isPinnedCopy ||
      !(
        membershipDragEnabled ||
        canDragSidebarRow(sortMode, entry.pinned === true)
      )
    )
      return undefined;
    return {
      attributes: groupedDrag.attributes,
      onPointerDown: (event): void => {
        groupedDrag.listeners?.onPointerDown?.(event);
      },
      isDragging: groupedDrag.isDragging,
    };
  }, [
    groupedDrag,
    isPinnedCopy,
    sortMode,
    entry.pinned,
    membershipDragEnabled,
  ]);

  const handleOpen = useCallback((): void => {
    onSelect(entry.id);
  }, [onSelect, entry.id]);
  const handleIntent = useCallback(
    (phase: 'start' | 'end', source: 'pointer' | 'focus'): void => {
      const target: ChatPrefetchTarget = {
        kind: 'worktree',
        projectId: workspaceId,
        worktreeId: entry.id,
        attentionLanding: true,
      };
      if (phase === 'start') noteChatIntent(target, source);
      else endChatIntent(target);
    },
    [workspaceId, entry.id],
  );
  const handleDeleteButton = useCallback(
    (): void => beginRemovalConfirmation('delete'),
    [beginRemovalConfirmation],
  );
  const handleArchiveButton = useCallback(
    (): void => beginRemovalConfirmation('archive'),
    [beginRemovalConfirmation],
  );
  const handleTogglePinButton = useMemo(
    () =>
      onSetPinned === undefined
        ? undefined
        : (pinned: boolean): void => onSetPinned(entry.id, pinned),
    [onSetPinned, entry.id],
  );

  const entryPinned = entry.pinned === true;
  const renderMenu = useCallback(
    (menu: WorkEntryRowMenuRenderProps): JSX.Element => {
      // Built only while open: a closed menu reads no selection state.
      const selectionMenu =
        menu.open && selectionBinding !== undefined
          ? selectionBinding.menuItemsFor(selectionKey, {
              bulkPin: `${rowTestId}-bulk-pin`,
              bulkArchive: `${rowTestId}-bulk-archive`,
              bulkDelete: `${rowTestId}-bulk-delete`,
            })
          : undefined;
      const selectionItems = selectionMenu?.items ?? [];
      const runSelectionItem = (action: WorktreeMenuItem): void => {
        if (action.role !== 'menuitemradio') menu.close();
        action.onSelect?.();
      };
      return (
        <SidebarWorkEntryMenuSurface menu={menu}>
          {selectionMenu?.replacesMenu === true ? (
            <ActionMenuRowStyle>
              <WorktreeActionMenuItems
                // The selection's group moves sit after its Pin row, as the
                // row's own group items do.
                items={withSelectionGroupItems(
                  selectionItems,
                  groupMenu && !isPinnedCopy ? groupMenu : [],
                )}
                onSelect={runSelectionItem}
              />
            </ActionMenuRowStyle>
          ) : (
            <SidebarWorkEntryMenuItems
              autoDelete={autoDelete.autoDelete}
              onAutoDeleteDisarm={autoDelete.onAutoDeleteDisarm}
              workspaceId={workspaceId}
              entryId={entry.id}
              menu={menu}
              afterPin={
                groupMenu && !isPinnedCopy ? (
                  <WorktreeActionMenuItems
                    items={groupMenu}
                    onSelect={(action): void => {
                      menu.close();
                      action.onSelect?.();
                    }}
                  />
                ) : undefined
              }
              pinned={entryPinned}
              onTogglePin={
                onSetPinned === undefined
                  ? undefined
                  : (pinned): void => onSetPinned(entry.id, pinned)
              }
              onRename={(): void => {
                setRenaming(true);
              }}
              done={isDone}
              onToggleDone={(status): void => onSetStatus(entry.id, status)}
              onCollaborateLive={
                onCollaborateLive === undefined
                  ? undefined
                  : (): void => onCollaborateLive(entry.id)
              }
              onArchive={handleArchiveButton}
              archiveTitle={ARCHIVE_TOOLTIP}
              onDelete={handleDeleteButton}
              deleteTitle={deleteTitle}
              removalDisabledReason={removalDisabledReason}
              beforeRemoval={
                selectionItems.length > 0 ? (
                  <WorktreeActionMenuItems
                    items={selectionItems}
                    onSelect={runSelectionItem}
                  />
                ) : undefined
              }
            />
          )}
        </SidebarWorkEntryMenuSurface>
      );
    },
    [
      autoDelete.autoDelete,
      autoDelete.onAutoDeleteDisarm,
      groupMenu,
      isPinnedCopy,
      workspaceId,
      entryPinned,
      onSetPinned,
      entry.id,
      isDone,
      onSetStatus,
      onCollaborateLive,
      deleteTitle,
      removalDisabledReason,
      selectionBinding,
      selectionKey,
      rowTestId,
      handleArchiveButton,
      handleDeleteButton,
    ],
  );
  // The preview reads the latest entry once, when it opens, so the row's
  // slot does not change identity (and re-render the memoized row) every
  // time a list refresh hands this host a new entry object.
  const latestEntryRef = useRef(entry);
  useEffect(() => {
    latestEntryRef.current = entry;
  }, [entry]);
  const readUnreadRows = useCallback(
    (): ChatPreviewRow[] =>
      buildWorkEntryUnreadRows(entryKey, latestEntryRef.current),
    [entryKey],
  );
  const renderUnreadPreview = useCallback(
    (anchorRect: DOMRect): JSX.Element => (
      <SidebarWorkEntryUnreadPreview
        anchorRect={anchorRect}
        readRows={readUnreadRows}
      />
    ),
    [readUnreadRows],
  );

  // BOTS-21: a Bot-created entry shows its creator. CAN-9004: a messaging
  // channel's conversations entry shows that channel's mark. The two never
  // meet: the computer creates conversations entries, never a Bot. Other rows
  // are unchanged.
  const creatorBotId = entry.createdBy?.botId;
  const messagingChannel = entry.messagingChannel;
  // CAN-10389: a Bot's task waiting for a free slot draws the hourglass.
  const held = useBotHeldRow(workspaceId, entry.id);
  const creatorSlot = useMemo(() => {
    const creatorMark =
      messagingChannel !== undefined ? (
        <span
          className="inline-flex"
          data-testid={`sidebar-messaging-channel-mark-${messagingChannel}`}
        >
          <MessagingChannelMark channel={messagingChannel} />
        </span>
      ) : creatorBotId === undefined ? undefined : (
        <DesktopBotCreatorMark
          botId={creatorBotId}
          projectId={workspaceId}
          taskId={entry.id}
          {...(pinnedSurface === undefined
            ? {}
            : { testIdSuffix: pinnedSurface })}
        />
      );
    const originLabel =
      originFolderName !== undefined && originFolderName.trim().length > 0 ? (
        <span
          className={`${POSTHOG_REPLAY_MASK_CLASS} max-w-24 truncate text-2xs fg-quaternary`}
          data-testid={workEntryRowTestId(
            rowTestId,
            '-origin-folder',
            pinnedSurface,
          )}
        >
          {originFolderName}
        </span>
      ) : undefined;
    if (creatorMark !== undefined && originLabel !== undefined) {
      return (
        <span className="inline-flex items-center gap-1">
          {creatorMark}
          {originLabel}
        </span>
      );
    }
    return creatorMark ?? originLabel;
  }, [
    messagingChannel,
    creatorBotId,
    workspaceId,
    entry.id,
    pinnedSurface,
    originFolderName,
    rowTestId,
  ]);

  const commitRename = useCallback(
    (value: string): void => {
      const trimmed = value.trim();
      setRenaming(false);
      if (trimmed === entry.title) {
        return;
      }
      // An emptied title clears the rename override (falls back to the
      // chat-derived title).
      onRename(entry.id, trimmed.length > 0 ? trimmed : null);
    },
    [entry.id, entry.title, onRename],
  );

  return (
    <>
      <WorkEntryRow
        {...autoDelete}
        title={entry.title}
        testId={rowTestId}
        entryId={entry.id}
        status={isDone ? 'done' : 'active'}
        statusPlacement={earlyAccess ? 'leading' : 'trailing'}
        selected={selected}
        working={isThinking}
        held={held}
        backgroundTasks={backgroundTasks}
        hasPendingQuestion={hasPendingQuestion}
        hasUnread={hasUnread}
        pinnedToTop={entryPinned}
        lastActivityAt={earlyAccess ? workEntryRecencyMs(entry) : undefined}
        pinnedSurface={pinnedSurface}
        selectedPinSeat={selectedPinSeat}
        disableSelectedPin={disableSelectedPin === true}
        removing={deleting || batchRemoving}
        multiSelect={multiSelect}
        drag={drag}
        onOpen={handleOpen}
        onIntent={deleting ? undefined : handleIntent}
        onDelete={handleDeleteButton}
        deleteDisabledReason={removalDisabledReason}
        // Early access: hover offers Pin and Archive (as focused worktree
        // rows do); Delete and the rest stay in the right-click menu.
        hoverActions={earlyAccess ? 'compact' : 'classic'}
        onTogglePin={handleTogglePinButton}
        onArchive={handleArchiveButton}
        archiveDisabledReason={removalDisabledReason}
        renderMenu={renderMenu}
        renderUnreadPreview={renderUnreadPreview}
        creatorSlot={creatorSlot}
      />
      {renaming && (
        <RenameDialog
          title={`Rename ${CHAT_UNIT_LABEL.toLowerCase()}`}
          label="Name"
          initialValue={entry.title}
          submitLabel="Rename"
          onSubmit={commitRename}
          onClose={() => setRenaming(false)}
          titleId={`rename-work-entry-${entry.id}-title`}
          inputId={`rename-work-entry-${entry.id}`}
          dataTestId={`sidebar-work-entry-${entry.id}-rename-dialog`}
          inputTestId={workEntryRowTestId(
            rowTestId,
            '-rename-input',
            pinnedSurface,
          )}
        />
      )}
      {confirmingRemoval !== null && (
        <WorkEntryRemovalConfirmDialog
          projectId={workspaceId}
          entryId={entry.id}
          mode={confirmingRemoval}
          entryTitle={entry.title}
          retentionDays={effectiveRetentionDays}
          rowTestId={rowTestId}
          pinnedSurface={pinnedSurface}
          busy={removalBusy}
          blockedReason={removalBlockedNow}
          // The re-check disables the action but keeps Cancel live, so the
          // user can still back out while it runs.
          confirmDisabled={isRecheckingRemoval}
          onCancel={cancelRemovalConfirmation}
          onConfirm={() => void handleConfirmRemoval()}
        />
      )}
    </>
  );
}

// Only the shared group renderer registers entry drags. Sticky copies are inert.
const SidebarWorkEntryRow = memo(SidebarWorkEntryRowContent);

export interface SidebarCoworkWorkspaceRowProps {
  /** Cowork workspace to render as a work-entry-list row in the unified sidebar. */
  item: CoworkSidebarItem;
  /** Adds the expanded-row separation only when another workspace follows. */
  hasFollowingWorkspace?: boolean;
  /** Omits the redundant group row when this is the only workspace. */
  hideWorkspaceHeader?: boolean;
  /**
   * Collapse owned by a section header outside this row, for a row rendered
   * with `hideWorkspaceHeader` (the Chats section). Collapsed, the row keeps
   * only its selected entry, as it does under its own collapsed header.
   */
  sectionCollapsed?: boolean;
  /**
   * Disables the drag handle, matching `ProjectSection`'s usage for the
   * "Hidden Projects" group (those rows are not reorderable there).
   */
  disableDrag?: boolean;
  /** Uses the parent workspace DnD state to dim the authoritative header. */
  workspaceDragActive?: boolean;
  /** Static insertion marker owned by the parent workspace DnD context. */
  workspaceDropIndicatorPosition?: 'before' | 'after' | null;
  /**
   * Marks this row as the onboarding sidebar tour's "Chat" stop. The
   * `sidebar-chat` anchor lived on the retired `SidebarCoworkSection`
   * header; in the blended list exactly one cowork row (the first visible
   * one) must carry it so the tour popover and its Electron coverage
   * (`onboarding-tour-anchors.spec.mjs`) can resolve a unique element.
   */
  isTourAnchor?: boolean;
  /**
   * Caps the entry list, revealing the rest behind a "Show all" toggle. The
   * Chats section sits above the project list, so it shows only the most
   * recent few by default (CAN-2363).
   */
  maxEntries?: number;
  /**
   * Renders the row outside the sidebar's workspace list, so it advertises
   * neither `data-workspace-expanded` nor `data-sidebar-workspace-id`. The
   * Chats section sits above the Projects list and is not a project, so it
   * must stay out of the workspace counts, sticky slots, and pin measurement
   * that key off those marks (CAN-2363).
   */
  excludeFromWorkspaceList?: boolean;
  /**
   * Seats this workspace's selected-row pin somewhere other than the Projects
   * band. The Chats section passes `'chats'`: its rows have no workspace
   * header, and the sticky Chats header they belong to sits ABOVE the band,
   * so the copy seats under that header instead.
   */
  selectedPinSeat?: SelectedPinSeat;
  /**
   * Lists one `None found` row while the workspace has nothing to show, the
   * row an empty Projects list shows. The Chats section sets it in an
   * organization, where both sections read the same when empty (CAN-3550).
   */
  listsNoneFoundWhenEmpty?: boolean;
  /** The empty row's line. Unset keeps `None found`. */
  emptyLabel?: string;
  /**
   * Opens the Move to organization dialog for this project. The host passes
   * it only for a Personal Cowork project that can move, and keeps the
   * reference stable so the memoized row does not re-render.
   */
  onMoveToOrganizationRequested?: (workspaceId: string) => void;
  /**
   * The rail's bulk selection for this workspace's Work Entry rows
   * (CAN-3975); absent where the host wired no Work Entry removal.
   */
  workEntryMultiSelect?: WorkEntryMultiSelectBinding;
  excludePinnedChats?: boolean;
  hoistedPinnedChats?: readonly HoistedDesktopPinnedChat[];
  selectedHoistedChat?: HoistedDesktopPinnedChat;
  pinnedChatsContextKey?: string;
}

/**
 * Work Entry list row for a single Cowork workspace, rendered inline in the
 * shared rail's Projects list alongside git project rows. Lists the workspace's Work Entries flat in recency order (the list
 * IPC orders by `lastMessageAt ?? createdAt` desc — no date group headers),
 * with a legacy read-only "Archived" subgroup, a new-work-entry button, and
 * settings popovers. Each cowork workspace participates in the same
 * drag-reorder `SortableContext` as git workspaces (mixed-type ordering
 * lives in a single `order` domain in `workspaces/index.json`).
 */
function SidebarCoworkWorkspaceRowImpl({
  item,
  hasFollowingWorkspace,
  hideWorkspaceHeader,
  sectionCollapsed,
  disableDrag,
  workspaceDragActive,
  workspaceDropIndicatorPosition,
  isTourAnchor,
  selectedPinSeat,
  maxEntries,
  excludeFromWorkspaceList,
  listsNoneFoundWhenEmpty = false,
  emptyLabel,
  onMoveToOrganizationRequested,
  workEntryMultiSelect,
  excludePinnedChats = false,
  hoistedPinnedChats,
  selectedHoistedChat,
  pinnedChatsContextKey,
}: SidebarCoworkWorkspaceRowProps): JSX.Element {
  const navigate = useNavigationStore((s) => s.navigate);
  const openWorkspaceSettingsModal = useNavigationStore(
    (s) => s.openWorkspaceSettingsModal,
  );

  const activeChatProjectId = useStandaloneChatStore(
    (s) => s.activeChatProjectId,
  );
  const isActive = item.id === activeChatProjectId;
  const archiveOverlayChatId = useStandaloneChatStore(
    (s) => s.archiveOverlayChatId,
  );
  // Cowork rows share the same persisted workspace-index `collapsed` field
  // and save path as code workspaces. Keeping this on the sidebar item means
  // the state is restored by projectsStore after a renderer reload/restart.
  // Without its own header the row follows the section that heads it.
  const expanded =
    hideWorkspaceHeader === true ? sectionCollapsed !== true : !item.collapsed;
  const toggleCollapsed = useProjectsStore((s) => s.toggleCollapsed);
  // A refresh couldn't read this project's settings, so the row shows its
  // last loaded state (CAN-7883). The warning rides the header instead of a
  // second row, and Reload retries the list.
  const loadFailed = useProjectsStore((s) =>
    s.projectLoadWarnings.some(
      (warning) =>
        warning.code === 'workspace-load-failed' &&
        warning.workspaceId === item.id,
    ),
  );
  const [reloadingProjects, setReloadingProjects] = useState(false);
  const reloadProjects = (): void => {
    if (reloadingProjects) return;
    setReloadingProjects(true);
    // Without `requireSuccess` the load resolves after a failure too, which
    // the store reports; the header only stops waiting.
    void useProjectsStore
      .getState()
      .loadProjects({ silent: true })
      .finally((): void => setReloadingProjects(false));
  };
  const loadSidebarProjectEntries = useStandaloneChatStore(
    (s) => s.loadSidebarProjectEntries,
  );
  const setWorkspacePinned = useProjectsStore(
    (state) => state.setWorkspacePinned,
  );
  const setWorkspaceItemSortMode = useProjectsStore(
    (state) => state.setWorkspaceItemSortMode,
  );
  const reorderWorkEntries = useStandaloneChatStore(
    (s) => s.reorderWorkEntries,
  );
  const renameWorkEntry = useStandaloneChatStore((s) => s.renameWorkEntry);
  const setWorkEntryPinned = useStandaloneChatStore(
    (s) => s.setWorkEntryPinned,
  );
  const setWorkEntryStatus = useStandaloneChatStore(
    (s) => s.setWorkEntryStatus,
  );
  const deleteWorkEntry = useStandaloneChatStore((s) => s.deleteWorkEntry);
  const loadLegacyArchivedChats = useStandaloneChatStore(
    (s) => s.loadLegacyArchivedChats,
  );

  const {
    isActiveOnChatPage,
    storedWorkEntries,
    storedSidebarEntriesLoaded,
    entrySortMode,
    scope,
    itemGroups,
    allVisibleWorkEntries,
    visibleWorkEntries,
    allItemBlocks,
    itemBlocks,
    cappedBlocks,
    earlierChats,
  } = useCoworkChatList({
    workspaceId: item.id,
    itemSortMode: item.itemSortMode,
    maxEntries,
    excludePinned: excludePinnedChats,
  });
  useEffect(() => {
    observeCoworkSidebarEntries(item.id, storedWorkEntries);
  }, [item.id, storedWorkEntries]);
  const publishChatListSettings = useCoworkChatListSettingsStore(
    (state) => state.publish,
  );
  useEffect(() => {
    if (maxEntries === undefined) return;
    publishChatListSettings(item.id, { maxEntries });
  }, [publishChatListSettings, item.id, maxEntries]);

  // Persisted rows may mount already expanded after a renderer reload. Load
  // inactive-project entries in that case instead of relying on an in-memory
  // toggle event to trigger the lazy fetch.
  useEffect(() => {
    if (expanded && !isActive && !storedSidebarEntriesLoaded) {
      void loadSidebarProjectEntries(item.id).catch(() => {
        // Entry-list loads are best-effort; the active page can retry later.
      });
    }
  }, [
    expanded,
    isActive,
    item.id,
    loadSidebarProjectEntries,
    storedSidebarEntriesLoaded,
  ]);

  // Legacy (read-only) archived chats, counted into the "Archived and
  // deleted" link; loaded lazily once the row expands.
  const storedLegacyArchivedLoaded = useStandaloneChatStore(
    (s) => s.legacyArchivedByProject[item.id] !== undefined,
  );
  const storedArchivedChats = useStandaloneChatStore(
    (s) => s.legacyArchivedByProject[item.id] ?? EMPTY_LEGACY_ARCHIVED,
  );
  const archivedChats = storedArchivedChats;
  const hoistedChats =
    hideWorkspaceHeader === true
      ? (hoistedPinnedChats ?? EMPTY_HOISTED_PINNED_CHATS)
      : EMPTY_HOISTED_PINNED_CHATS;
  const activeSelectedHoisted =
    hideWorkspaceHeader === true ? selectedHoistedChat : undefined;
  const showsExpandedContent =
    expanded &&
    (hoistedChats.length > 0 ||
      visibleWorkEntries.length > 0 ||
      archivedChats.length > 0);
  useEffect(() => {
    if (expanded && !storedLegacyArchivedLoaded) {
      void loadLegacyArchivedChats(item.id).catch(() => {
        // Legacy archive loads are best-effort; the subgroup stays hidden.
      });
    }
  }, [expanded, storedLegacyArchivedLoaded, loadLegacyArchivedChats, item.id]);

  // Retained ("Archived" / "Deleted") work-entry containers, counted into the
  // same link; loaded lazily once the row expands.
  const archivedEntries = useArchivedContainersStore(
    (s) => s.byWorkspace[item.id] ?? EMPTY_ARCHIVED_CONTAINERS,
  );
  // Removals still being captured count immediately so the link reacts the
  // moment the entry leaves the list, not when main finishes cleanup.
  const pendingArchivedEntries = useArchivedContainersStore(
    (s) => s.pendingByWorkspace[item.id] ?? EMPTY_PENDING_ARCHIVED_CONTAINERS,
  );
  const archivedContainersLoaded = useArchivedContainersStore(
    (s) => s.loadedWorkspaces[item.id] === true,
  );
  const archivedContainersLoading = useArchivedContainersStore(
    (s) => s.loadingWorkspaces[item.id] === true,
  );
  useEffect(() => {
    if (expanded && !archivedContainersLoaded) {
      // loadForWorkspace is best-effort (errors swallowed in the store).
      void useArchivedContainersStore.getState().loadForWorkspace(item.id);
    }
  }, [expanded, archivedContainersLoaded, item.id]);

  const listsContent =
    hoistedChats.length > 0 ||
    visibleWorkEntries.length > 0 ||
    itemBlocks.length > 0 ||
    archivedChats.length > 0 ||
    archivedEntries.length > 0 ||
    pendingArchivedEntries.length > 0 ||
    archivedContainersLoading;
  // Main's count says whether the workspace has live entries before their
  // list arrives, so the row never flashes over chats that are still loading.
  const workEntriesSettled =
    (item.workEntryCount ?? 0) === 0 || storedWorkEntries.length > 0;
  const showsNoneFound =
    listsNoneFoundWhenEmpty && expanded && !listsContent && workEntriesSettled;

  // The archived container currently open in the viewer for THIS workspace
  // (primitive selector so unrelated viewer changes don't re-render the row).
  const openContainerId = useArchivedContainersStore((s) =>
    s.viewer !== null && s.viewer.workspaceId === item.id
      ? s.viewer.containerId
      : null,
  );
  const archivedOverviewOpen = useArchivedContainersStore(
    (s) => s.overview?.workspaceId === item.id,
  );
  // This project's More page, or an archived chat opened from it, is on
  // screen. It is keyed by the project it was opened for, which need not be
  // the active chat project. The page is read only while one is open here, so
  // a move between pages renders no other project's row.
  const morePageShown = useNavigationStore(
    (s) =>
      (archivedOverviewOpen || openContainerId !== null) &&
      s.activePage === 'chat',
  );

  // Effective deletion-retention window for this workspace's work entries:
  // drives the Delete tooltip / confirmation copy on entry rows.
  const effectiveRetentionDays = resolveArchiveRetentionDays(
    'cowork',
    item.archiveRetentionDays,
  );

  const [removingEntryIds, setRemovingEntryIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [removingHoistedKeys, setRemovingHoistedKeys] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [hoistedGroupEditor, setHoistedGroupEditor] = useState<{
    readonly workspaceId: string;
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
  const allGroupsByScope = useSidebarItemGroupsStore((s) => s.byScope);
  const allOrdersByScope = useSidebarItemGroupsStore((s) => s.orderByScope);
  const contextMenuAnchorRef = useRef<HTMLSpanElement | null>(null);
  const contextMenuReturnFocusRef = useRef<HTMLElement | null>(null);
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
  } | null>(null);
  const openContextMenu = useCallback(
    (target: HTMLElement, x: number, y: number): void => {
      contextMenuReturnFocusRef.current = target;
      target.focus({ preventScroll: true });
      const rect = target.getBoundingClientRect();
      setContextMenu(
        x === 0 && y === 0 ? { x: rect.left, y: rect.bottom } : { x, y },
      );
    },
    [],
  );
  // A project menu pick: close the menu, hand focus back to the row (as a
  // Menu pick does), then run the row's action unless it is disabled.
  const runContextMenuAction = useCallback(
    (action: {
      readonly disabled?: boolean;
      readonly onSelect?: () => void;
    }): void => {
      if (action.disabled === true || !action.onSelect) return;
      setContextMenu(null);
      contextMenuReturnFocusRef.current?.focus({ preventScroll: true });
      action.onSelect();
    },
    [],
  );
  const workspaceRootRef = useRef<HTMLDivElement | null>(null);
  // The root as state, so the seat lookup re-runs once the rail has seated
  // its slot rows (a commit after this row mounts on the shared rail).
  const [workspaceRoot, setWorkspaceRoot] = useState<HTMLDivElement | null>(
    null,
  );
  const stickySlotHost = useStickyWorkspaceSlotHost(workspaceRoot, item.id);

  const {
    setNodeRef,
    transform,
    transition,
    isDragging,
    attributes,
    listeners,
  } = useSortable({ id: item.id, disabled: disableDrag });

  const workspaceHeaderStyle = {
    transform: CSS.Transform.toString(transform),
    transition,
  };
  const workspaceHeaderDragging = Boolean(workspaceDragActive || isDragging);
  const suppressHeaderClickRef = useRef(false);

  // Arm the guard for the whole drag; it is consumed by the drag gesture's
  // own synthetic click (see the click-capture handler below) or dropped when
  // a fresh pointer interaction starts. A next-task expiry timer is not
  // enough: an Escape-cancelled drag ends while the pointer is still held, so
  // its synthetic click only arrives at the eventual pointerup — arbitrarily
  // later than any fixed expiry — and the click-toggling icon slot would
  // otherwise collapse the row whose drag the user just cancelled.
  useEffect(() => {
    if (workspaceHeaderDragging) {
      suppressHeaderClickRef.current = true;
    }
  }, [workspaceHeaderDragging]);

  const sortableWorkspacePointerDown = listeners?.onPointerDown as
    | ((event: PointerEvent<HTMLDivElement>) => void)
    | undefined;
  const isWorkspaceHeaderDragActivator = (
    target: EventTarget | null,
  ): boolean =>
    target instanceof HTMLElement &&
    target.closest('[data-workspace-drag-activator]') !== null;
  const selectWorkspaceHeaderDragNode = (
    event: PointerEvent<HTMLDivElement>,
  ): void => {
    // A new pointer interaction begins: drop any guard left armed by a drag
    // whose synthetic click never reached this header, so this gesture's own
    // click is not swallowed as though it belonged to that drag.
    suppressHeaderClickRef.current = false;
    if (disableDrag || !isWorkspaceHeaderDragActivator(event.target)) return;
    setNodeRef(event.currentTarget);
  };
  // Keyboard activations (Enter/Space) synthesize their own click, and a
  // keyboard drag's terminating key press is preventDefaulted by dnd-kit's
  // KeyboardSensor — it never produces the click that consumes the guard. Drop
  // the guard for activation keys so the next keyboard toggle after a keyboard
  // reorder is not silently swallowed. Escape deliberately does NOT clear it:
  // an Escape-cancelled pointer drag relies on the guard surviving until the
  // still-held pointer's release click.
  const handleWorkspaceHeaderKeyDownCapture = (
    event: KeyboardEvent<HTMLDivElement>,
  ): void => {
    if (event.key === 'Enter' || event.key === ' ') {
      suppressHeaderClickRef.current = false;
    }
  };
  const handleWorkspaceHeaderPointerDown = (
    event: PointerEvent<HTMLDivElement>,
  ): void => {
    if (
      disableDrag ||
      !sortableWorkspacePointerDown ||
      !isWorkspaceHeaderDragActivator(event.target)
    ) {
      return;
    }
    const activator = (event.target as HTMLElement).closest<HTMLElement>(
      '[data-workspace-drag-activator]',
    );
    if (activator?.dataset.workspaceDragActivator === 'label') {
      sortableWorkspacePointerDown(event);
    }
  };
  const handleWorkspaceHeaderClickCapture = (
    event: MouseEvent<HTMLDivElement>,
  ): void => {
    if (!suppressHeaderClickRef.current) return;
    suppressHeaderClickRef.current = false;
    event.preventDefault();
    event.stopPropagation();
  };

  // Selected-item pinning: when this cowork workspace owns the active work
  // entry (chat page) and that entry's row is rendered in flow, portal
  // pinned copies of the workspace header + entry row into the dedicated pin
  // hosts. AppSidebar's scroll sync reveals them while the selection would
  // otherwise scroll out of view (see sticky-selected-item.ts).
  const selectedEntryId = useSelectedCoworkEntryId(item.id);
  const selectedEntry =
    selectedEntryId !== null
      ? visibleWorkEntries.find((entry) => entry.id === selectedEntryId)
      : undefined;
  // A collapsed cowork workspace keeps exactly its active entry row
  // rendered, stuck directly under the header — the selection never
  // disappears behind a collapse, in flow or in the pinned bands.
  const showsCollapsedSelectedEntry =
    !expanded &&
    (activeSelectedHoisted !== undefined || selectedEntry !== undefined);
  const selectedBlock = itemBlocks.find((block) =>
    block.units.some((unit) => unit.rootId === selectedEntry?.id),
  );
  const unitLabel = excludeFromWorkspaceList
    ? {
        singular: CHAT_UNIT_LABEL.toLowerCase(),
        plural: CHAT_UNIT_LABEL_PLURAL.toLowerCase(),
      }
    : { singular: 'task', plural: 'tasks' };
  const selectedEntryRendered =
    activeSelectedHoisted !== undefined || selectedEntry !== undefined;
  const [selectedPinHosts, setSelectedPinHosts] =
    useState<SelectedPinHosts | null>(null);
  const [chatsPinHosts, setChatsPinHosts] =
    useState<ChatsSelectedPinHosts | null>(null);
  const chatsSeat = selectedPinSeat === 'chats';
  const disableSelectedPin = chatsSeat && itemGroups.length > 0;
  // The hosts are the rail's own pin seats, found whether or not an entry is
  // selected: copies portal into them only while one is. Finding them ahead
  // lets a selection render its copies in its own commit, instead of a second
  // render of the whole row in the switch's first frame. A selection still
  // looks again, in case the rail made its seats later; hosts that did not
  // change keep their state.
  useLayoutEffect(() => {
    const origin = workspaceRootRef.current;
    const nextSelected =
      !disableSelectedPin && !chatsSeat ? findSelectedPinHosts(origin) : null;
    const nextChats =
      !disableSelectedPin && chatsSeat
        ? findChatsSelectedPinHosts(origin)
        : null;
    setSelectedPinHosts((previous) =>
      sameSelectedPinHosts(previous, nextSelected) ? previous : nextSelected,
    );
    setChatsPinHosts((previous) =>
      previous?.top === nextChats?.top &&
      previous?.bottomRow === nextChats?.bottomRow
        ? previous
        : nextChats,
    );
  }, [selectedEntryRendered, chatsSeat, disableSelectedPin]);

  const renderPinnedSelectedEntryRow = (
    surface: 'pin-top' | 'pin-bottom',
  ): JSX.Element | null => {
    if (activeSelectedHoisted) {
      const ownerId = activeSelectedHoisted.workspace.id;
      const ownerGroups =
        allGroupsByScope[
          sidebarItemGroupScopeKey({ workspaceLocalId: ownerId })
        ] ?? [];
      const memberGroup = ownerGroups.find((group) =>
        group.memberIds.includes(activeSelectedHoisted.entry.id),
      );
      return (
        <div className="relative">
          {memberGroup && (
            <SidebarGroupStrip
              color={sidebarItemGroupColor(memberGroup.color)}
            />
          )}
          <SidebarWorkEntryRow
            workspaceId={ownerId}
            originFolderName={activeSelectedHoisted.originFolderName}
            entry={activeSelectedHoisted.entry}
            onSelect={(entryId): void => openHoistedEntry(ownerId, entryId)}
            onRename={(entryId, title): void =>
              renameHoistedEntry(ownerId, entryId, title)
            }
            onDelete={(entryId, options): Promise<void> =>
              deleteHoistedEntry(ownerId, entryId, options)
            }
            onSetStatus={(entryId, status): void =>
              setHoistedEntryStatus(ownerId, entryId, status)
            }
            onSetPinned={(entryId, pinned): void =>
              setHoistedEntryPinned(ownerId, entryId, pinned)
            }
            onCollaborateLive={collaborateLiveFor(ownerId)}
            deleting={removingHoistedKeys.has(activeSelectedHoisted.hoistedKey)}
            effectiveRetentionDays={
              activeSelectedHoisted.effectiveRetentionDays
            }
            pinnedSurface={surface}
          />
        </div>
      );
    }
    if (!selectedEntry) return null;
    return (
      <div className="relative">
        {selectedBlock?.group && (
          <SidebarGroupStrip
            color={sidebarItemGroupColor(selectedBlock.group.color)}
          />
        )}
        <SidebarWorkEntryRow
          workspaceId={item.id}
          entry={selectedEntry}
          onSelect={handleOpenEntry}
          onRename={handleRenameEntry}
          onDelete={handleDeleteEntry}
          onSetStatus={handleSetEntryStatus}
          onSetPinned={handleSetEntryPinned}
          onCollaborateLive={handleCollaborateLive}
          deleting={removingEntryIds.has(selectedEntry.id)}
          effectiveRetentionDays={effectiveRetentionDays}
          pinnedSurface={surface}
        />
      </div>
    );
  };

  const handleToggleExpanded = useCallback(
    (event: MouseEvent<HTMLButtonElement>): void => {
      if (expanded) {
        scheduleStickyCollapseScrollAdjust(
          workspaceRootRef.current ??
            event.currentTarget.closest<HTMLElement>(
              '[data-workspace-expanded]',
            ),
        );
      }
      // Pointer-activated toggles retain DOM focus, which keeps the
      // focus-within hover reveal (icon→chevron swap, trailing actions) lit
      // after the pointer leaves the row. Clear only non-focus-visible focus
      // so keyboard activation keeps its focus location, matching
      // ProjectHeader's clearPointerFocus behavior on code workspace rows.
      if (!event.currentTarget.matches(':focus-visible')) {
        event.currentTarget.blur();
      }
      void toggleCollapsed(item.id);
    },
    [expanded, toggleCollapsed, item.id],
  );

  // The row's hover highlight spans the whole header, so the disclosure
  // hitbox matches it: clicks on the row background (padding, gaps, the
  // strips around the controls) toggle, while buttons keep their own actions
  // and the trailing hover-action region stays inert so a near-miss on
  // preferences/new-task cannot collapse the row.
  const handleHeaderBackgroundClick = useCallback(
    (event: MouseEvent<HTMLDivElement>): void => {
      if (event.target instanceof Element) {
        if (event.target.closest('[data-workspace-header-actions]')) {
          return;
        }
        const button = event.target.closest('button');
        // Buttons own their actions — except the icon drag handle: for
        // keyboard/AT it is a pure reorder control (Enter/Space pick up
        // dnd-kit's sortable, matching its "Reorder" name), while a plain
        // POINTER click that never became a drag falls through to this row
        // toggle so the hover-revealed chevron still responds to clicks.
        // Keyboard activation synthesizes detail-0 clicks and must not fall
        // through — a "Reorder" control collapsing the row would contradict
        // its announced semantics when dragging is disabled.
        if (
          button &&
          (button.dataset.workspaceDragActivator !== 'icon' ||
            event.detail === 0)
        ) {
          return;
        }
      }
      if (expanded) {
        scheduleStickyCollapseScrollAdjust(
          workspaceRootRef.current ??
            event.currentTarget.closest<HTMLElement>(
              '[data-workspace-expanded]',
            ),
        );
      }
      // The header itself is click-focusable (tabIndex={-1}) and
      // :focus-within matches the focused element too, so pointer-acquired
      // focus would keep the hover reveal lit after the pointer leaves.
      // Clear it like handleToggleExpanded does; keyboard focus stays.
      const active = event.currentTarget.ownerDocument.activeElement;
      if (
        active instanceof HTMLElement &&
        event.currentTarget.contains(active) &&
        !active.matches(':focus-visible')
      ) {
        active.blur();
      }
      void toggleCollapsed(item.id);
    },
    [expanded, toggleCollapsed, item.id],
  );

  const handleOpenEntry = useCallback(
    (entryId: string): void => {
      // Explicit navigation to a live entry dismisses the page-like archived
      // viewer (programmatic activations must not, so this lives on the click
      // handler rather than the selectWorktree funnel).
      openCoworkWorkEntryOnClick(item.id, entryId);
      // Navigating unconditionally is deliberate: the user clicked a row in
      // the chat sidebar, so the chat page plus the failure toast is the
      // recovery surface — the sidebar they need to retry from is only
      // visible on it.
      if (useNavigationStore.getState().activePage !== 'chat') {
        navigate('chat');
      }
    },
    [item.id, navigate],
  );

  // Live collaboration (CAN-10742): offered on a local Cowork project's
  // entries while this window may share live, as on worktree rows. Bots
  // aren't shared live yet.
  const liveShareOwner = useLiveShareOwnerAvailable();
  const collaborateLiveFor = useCallback(
    (workspaceId: string): ((entryId: string) => void) | undefined =>
      liveShareOwner && liveShareProjectEligible(workspaceId)
        ? (entryId): void => openLiveShareDialog(workspaceId, entryId)
        : undefined,
    [liveShareOwner],
  );
  const handleCollaborateLive = useMemo(
    () => collaborateLiveFor(item.id),
    [collaborateLiveFor, item.id],
  );

  const handleOpenArchivedOverview = useCallback((): void => {
    openArchivedOverviewSurface(item.id);
  }, [item.id]);

  const handleNewWorkEntry = useCallback((): void => {
    openNewCoworkTaskFromSidebar(item.id);
  }, [item.id]);

  const handleRenameEntry = useCallback(
    (entryId: string, title: string | null): void => {
      void renameWorkEntry(entryId, title, item.id).catch(() => {
        // Rename failures should not break the sidebar.
      });
    },
    [renameWorkEntry, item.id],
  );

  const handleSetEntryStatus = useCallback(
    (entryId: string, status: 'active' | 'done'): void => {
      void setWorkEntryStatus(entryId, status, item.id).catch(() => {
        // Status failures should not break the sidebar.
      });
    },
    [setWorkEntryStatus, item.id],
  );

  const setHoistedEntryPinned = useCallback(
    (workspaceId: string, entryId: string, pinned: boolean): void => {
      void setWorkEntryPinned(entryId, pinned, workspaceId).catch(
        (error: unknown): void => {
          useGitHubStore
            .getState()
            .addToast(
              pinned ? 'Failed to pin' : 'Failed to unpin',
              'error',
              undefined,
              { caught: error },
            );
        },
      );
    },
    [setWorkEntryPinned],
  );

  const handleSetEntryPinned = useCallback(
    (entryId: string, pinned: boolean): void => {
      setHoistedEntryPinned(item.id, entryId, pinned);
    },
    [setHoistedEntryPinned, item.id],
  );

  const handleDeleteEntry = useCallback(
    (
      entryId: string,
      options: { mode: WorkEntryRemovalMode },
    ): Promise<void> => {
      setRemovingEntryIds((current) => new Set(current).add(entryId));
      return deleteWorkEntry(entryId, item.id, {
        lockAfterArchive: options.mode === 'archive',
      })
        .catch(() => {
          // Delete failures should not break the sidebar.
        })
        .finally(() => {
          setRemovingEntryIds((current) => {
            const next = new Set(current);
            next.delete(entryId);
            return next;
          });
        });
    },
    [deleteWorkEntry, item.id],
  );

  const openHoistedEntry = useCallback(
    (workspaceId: string, entryId: string): void => {
      openCoworkWorkEntryOnClick(workspaceId, entryId);
      if (useNavigationStore.getState().activePage !== 'chat') {
        navigate('chat');
      }
    },
    [navigate],
  );
  const renameHoistedEntry = useCallback(
    (workspaceId: string, entryId: string, title: string | null): void => {
      void renameWorkEntry(entryId, title, workspaceId).catch(
        (error: unknown): void => {
          reportClientAppError(error);
        },
      );
    },
    [renameWorkEntry],
  );
  const setHoistedEntryStatus = useCallback(
    (workspaceId: string, entryId: string, status: 'active' | 'done'): void => {
      void setWorkEntryStatus(entryId, status, workspaceId).catch(
        (error: unknown): void => {
          reportClientAppError(error);
        },
      );
    },
    [setWorkEntryStatus],
  );
  const deleteHoistedEntry = useCallback(
    (
      workspaceId: string,
      entryId: string,
      options: { mode: WorkEntryRemovalMode },
    ): Promise<void> => {
      const key = hoistedPinnedChatKey(workspaceId, entryId);
      setRemovingHoistedKeys((current) => new Set(current).add(key));
      return deleteWorkEntry(entryId, workspaceId, {
        lockAfterArchive: options.mode === 'archive',
      })
        .catch((error: unknown): void => {
          reportClientAppError(error);
        })
        .finally((): void => {
          setRemovingHoistedKeys((current) => {
            const next = new Set(current);
            next.delete(key);
            return next;
          });
        });
    },
    [deleteWorkEntry],
  );

  const reportGroupError = (error: unknown): false => {
    useGitHubStore
      .getState()
      .addToast(
        error instanceof Error
          ? error.message
          : 'Group changes could not be saved. Try again.',
        'error',
        undefined,
        { caught: error },
      );
    return false;
  };
  const groupStore = useSidebarItemGroupsStore.getState();
  const groupCommands: CodeSidebarItemGroupCommands = {
    create: (itemId) => groupStore.create({ scope, itemId }),
    update: (groupId, patch): Promise<void | false> =>
      groupStore.update({ scope, groupId, ...patch }).catch(reportGroupError),
    ungroup: (groupId): void => {
      void groupStore.ungroup({ scope, groupId }).catch(reportGroupError);
    },
    moveItem: (itemId, drop): void => {
      const pins = visibleWorkEntries.filter((entry) => entry.pinned);
      if (!drop.membershipOnly && pins.some((entry) => entry.id === itemId)) {
        const remaining = pins.filter((entry) => entry.id !== itemId);
        const index = drop.before
          ? remaining.findIndex((entry) => entry.id === drop.before)
          : drop.after
            ? remaining.findIndex((entry) => entry.id === drop.after) + 1
            : -1;
        const target = index >= 0 ? pins[index]?.id : undefined;
        if (target)
          void reorderWorkEntries(item.id, itemId, target).catch(
            reportGroupError,
          );
        return;
      }
      void groupStore
        .moveItem(
          {
            scope,
            itemId,
            groupId: drop.groupId,
            ...(drop.before
              ? { before: drop.before }
              : drop.after
                ? { after: drop.after }
                : {}),
          },
          drop.membershipOnly,
        )
        .catch(reportGroupError);
    },
    moveGroup: (groupId, drop): void => {
      void groupStore
        .moveGroup({
          scope,
          groupId,
          ...(drop.before
            ? { before: drop.before }
            : drop.after
              ? { after: drop.after }
              : {}),
        })
        .catch(reportGroupError);
    },
  };
  const createInGroup = (groupId: string): void =>
    openNewCoworkTaskFromSidebar(item.id, { sidebarItemGroupId: groupId });
  const groupCommandsForWorkspace = (
    workspaceId: string,
  ): CodeSidebarItemGroupCommands => {
    if (workspaceId === item.id) return groupCommands;
    const wsScope = { workspaceLocalId: workspaceId };
    return {
      create: (itemId) => groupStore.create({ scope: wsScope, itemId }),
      update: (groupId, patch): Promise<void | false> =>
        groupStore
          .update({ scope: wsScope, groupId, ...patch })
          .catch(reportGroupError),
      ungroup: (groupId): void => {
        void groupStore
          .ungroup({ scope: wsScope, groupId })
          .catch(reportGroupError);
      },
      moveItem: (itemId, drop): void => {
        void groupStore
          .moveItem(
            {
              scope: wsScope,
              itemId,
              groupId: drop.groupId,
              ...(drop.before
                ? { before: drop.before }
                : drop.after
                  ? { after: drop.after }
                  : {}),
            },
            drop.membershipOnly,
          )
          .catch(reportGroupError);
      },
      moveGroup: (groupId, drop): void => {
        void groupStore
          .moveGroup({
            scope: wsScope,
            groupId,
            ...(drop.before
              ? { before: drop.before }
              : drop.after
                ? { after: drop.after }
                : {}),
          })
          .catch(reportGroupError);
      },
    };
  };
  const hoistedOwnerMenuCache = new Map<
    string,
    {
      readonly ownerGroups: typeof itemGroups;
      readonly ownerMode: SidebarSortMode;
      readonly ownerVisibleById: ReadonlyMap<string, CoworkWorkEntryMeta>;
      readonly ownerBlocks: readonly SidebarItemGroupBlock[];
      readonly itemBlockById: ReadonlyMap<string, SidebarItemGroupBlock>;
      readonly commands: CodeSidebarItemGroupCommands;
    }
  >();
  const hoistedGroupMenuFor = (
    hoisted: HoistedDesktopPinnedChat,
  ): WorktreeMenuItem[] => {
    const ownerId = hoisted.workspace.id;
    let ownerData = hoistedOwnerMenuCache.get(ownerId);
    if (!ownerData) {
      if (ownerId === item.id) {
        const ownerVisibleById = new Map(
          visibleWorkEntries.map((entry) => [entry.id, entry]),
        );
        const itemBlockById = new Map<string, SidebarItemGroupBlock>();
        for (const candidate of allItemBlocks) {
          if (candidate.kind === 'item')
            itemBlockById.set(candidate.id, candidate);
        }
        ownerData = {
          ownerGroups: itemGroups,
          ownerMode: entrySortMode,
          ownerVisibleById,
          ownerBlocks: allItemBlocks,
          itemBlockById,
          commands: groupCommands,
        };
      } else {
        const ownerScopeKey = sidebarItemGroupScopeKey({
          workspaceLocalId: ownerId,
        });
        const ownerGroups = allGroupsByScope[ownerScopeKey] ?? [];
        const ownerMode = resolveSidebarSortMode(
          hoisted.workspace.itemSortMode,
        );
        const chatState = useStandaloneChatStore.getState();
        const ownerRawEntries =
          ownerId === chatState.activeChatProjectId
            ? chatState.workEntries
            : (chatState.sidebarEntriesByProject[ownerId] ?? [hoisted.entry]);
        const ownerPlacementOrder = allOrdersByScope[ownerScopeKey];
        const ownerPlacedEntries =
          ownerPlacementOrder && ownerMode === 'manual'
            ? ((): CoworkWorkEntryMeta[] => {
                const byId = new Map(
                  ownerRawEntries.map((entry) => [entry.id, entry]),
                );
                return [
                  ...ownerPlacementOrder.flatMap((id) => {
                    const entry = byId.get(id);
                    byId.delete(id);
                    return entry ? [entry] : [];
                  }),
                  ...Array.from(byId.values()),
                ];
              })()
            : ownerRawEntries;
        const listedEmptyId =
          isActiveOnChatPage && ownerId === chatState.activeChatProjectId
            ? chatState.activeWorkEntryId
            : null;
        const ownerVisibleEntries = orderWorkEntryRows(
          ownerPlacedEntries.filter(
            (entry) =>
              entry.hasUserChanges === true ||
              entry.pinned === true ||
              entry.lastMessageAt !== undefined ||
              entry.id === listedEmptyId,
          ),
          ownerMode,
        );
        const ownerVisibleById = new Map(
          ownerVisibleEntries.map((entry) => [entry.id, entry]),
        );
        const ownerBlocks = buildSidebarItemGroupBlocks(
          ownerVisibleEntries.map((entry) => ({
            rootId: entry.id,
            itemIds: [entry.id],
            pinned: entry.pinned,
            recencyMs: workEntryRecencyMs(entry),
          })),
          ownerGroups,
          ownerMode,
        );
        const itemBlockById = new Map<string, SidebarItemGroupBlock>();
        for (const candidate of ownerBlocks) {
          if (candidate.kind === 'item')
            itemBlockById.set(candidate.id, candidate);
        }
        ownerData = {
          ownerGroups,
          ownerMode,
          ownerVisibleById,
          ownerBlocks,
          itemBlockById,
          commands: groupCommandsForWorkspace(ownerId),
        };
      }
      hoistedOwnerMenuCache.set(ownerId, ownerData);
    }
    const {
      ownerGroups,
      ownerMode,
      ownerVisibleById,
      ownerBlocks,
      itemBlockById,
      commands,
    } = ownerData;
    const block: SidebarItemGroupBlock = itemBlockById.get(
      hoisted.entry.id,
    ) ?? {
      kind: 'item',
      id: hoisted.entry.id,
      memberGroupId: ownerGroups.find((group) =>
        group.memberIds.includes(hoisted.entry.id),
      )?.id,
      units: [
        {
          rootId: hoisted.entry.id,
          itemIds: [hoisted.entry.id],
          pinned: true,
          recencyMs: workEntryRecencyMs(hoisted.entry),
        },
      ],
      visibleItemIds: [hoisted.entry.id],
    };
    return codeSidebarItemGroupRowMenu(
      {
        blocks: ownerBlocks,
        groups: ownerGroups,
        mode: ownerMode,
        commands,
        unitLabel,
        canDragRow: (id): boolean => {
          const target = ownerVisibleById.get(id);
          if (!target) return false;
          return (
            ownerGroups.length > 0 ||
            canDragSidebarRow(ownerMode, target.pinned === true)
          );
        },
        selectionCount: workEntryMultiSelect?.selection.count,
        isItemSelected:
          workEntryMultiSelect?.selection.active === true
            ? (id): boolean =>
                workEntryMultiSelect.selection.isSelected(
                  workEntryRowKey(ownerId, id),
                )
            : undefined,
        onError: reportGroupError,
        onEdit: (groupId, itemId): void => {
          const targetKey = hoistedPinnedChatKey(ownerId, itemId);
          const element = hoistedRowElementsRef.current.get(targetKey) ?? null;
          hoistedEditorAnchorRef.current = element;
          hoistedEditorReturnFocusRef.current =
            element?.querySelector<HTMLElement>(
              'button[aria-haspopup="menu"]',
            ) ?? element;
          setHoistedGroupEditor({ workspaceId: ownerId, groupId, itemId });
        },
      },
      block,
      hoisted.entry.id,
    );
  };
  const hoistedByKey = new Map(
    hoistedChats.map((hoisted) => [hoisted.hoistedKey, hoisted]),
  );
  const renderHoistedEntry = (hoisted: HoistedDesktopPinnedChat): ReactNode => {
    const ownerId = hoisted.workspace.id;
    return (
      <SidebarWorkEntryRow
        key={hoisted.hoistedKey}
        workspaceId={ownerId}
        selectionListId={item.id}
        originFolderName={hoisted.originFolderName}
        entry={hoisted.entry}
        onSelect={(entryId): void => openHoistedEntry(ownerId, entryId)}
        onRename={(entryId, title): void =>
          renameHoistedEntry(ownerId, entryId, title)
        }
        onDelete={(entryId, options): Promise<void> =>
          deleteHoistedEntry(ownerId, entryId, options)
        }
        onSetStatus={(entryId, status): void =>
          setHoistedEntryStatus(ownerId, entryId, status)
        }
        onSetPinned={(entryId, pinned): void =>
          setHoistedEntryPinned(ownerId, entryId, pinned)
        }
        onCollaborateLive={collaborateLiveFor(ownerId)}
        deleting={removingHoistedKeys.has(hoisted.hoistedKey)}
        effectiveRetentionDays={hoisted.effectiveRetentionDays}
        disableSelectedPin={disableSelectedPin}
        workEntryMultiSelect={workEntryMultiSelect}
        selectedPinSeat={selectedPinSeat}
        groupMenu={hoistedGroupMenuFor(hoisted)}
        sortMode={entrySortMode}
      />
    );
  };
  const renderEntry = (
    id: string,
    menu?: readonly WorktreeMenuItem[],
  ): ReactNode => {
    const entry = visibleWorkEntries.find((entry) => entry.id === id);
    return entry ? (
      <SidebarWorkEntryRow
        workspaceId={item.id}
        entry={entry}
        onSelect={handleOpenEntry}
        onRename={handleRenameEntry}
        onDelete={handleDeleteEntry}
        onSetStatus={handleSetEntryStatus}
        onSetPinned={handleSetEntryPinned}
        onCollaborateLive={handleCollaborateLive}
        deleting={removingEntryIds.has(entry.id)}
        effectiveRetentionDays={effectiveRetentionDays}
        disableSelectedPin={disableSelectedPin}
        workEntryMultiSelect={workEntryMultiSelect}
        selectedPinSeat={selectedPinSeat}
        groupMenu={menu}
        sortMode={entrySortMode}
        membershipDragEnabled={itemGroups.length > 0}
      />
    ) : null;
  };
  const renderBlocks = (
    blocks: readonly SidebarItemGroupBlock[],
    dragEnabled = true,
  ): ReactNode => (
    <CodeSidebarItemGroups
      blocks={blocks}
      menuBlocks={allItemBlocks}
      dragEnabled={dragEnabled}
      groups={itemGroups}
      mode={entrySortMode}
      commands={groupCommands}
      unitLabel={unitLabel}
      // A group kept past the cap for its selected chat opens the More page,
      // where the rest of its chats are, instead of expanding past the cap.
      onRetainedGroupToggle={handleOpenArchivedOverview}
      rowGap="hairline"
      itemGap="hairline"
      // A drag of a selected entry carries the whole selection.
      selectionCount={workEntryMultiSelect?.selection.count}
      isItemSelected={
        workEntryMultiSelect?.selection.active === true
          ? (id): boolean =>
              workEntryMultiSelect.selection.isSelected(
                workEntryRowKey(item.id, id),
              )
          : undefined
      }
      renderRow={(id, menu): ReactNode => renderEntry(id, menu)}
      renderPreview={(id): ReactNode => (
        <div className="flex h-7 items-center px-1.5 text-s fg-primary">
          <span className={POSTHOG_REPLAY_MASK_CLASS}>
            {visibleWorkEntries.find((entry) => entry.id === id)?.title}
          </span>
        </div>
      )}
      onCreate={createInGroup}
      onError={reportGroupError}
      canDragRow={(id): boolean =>
        itemGroups.length > 0 ||
        canDragSidebarRow(
          entrySortMode,
          allVisibleWorkEntries.find((entry) => entry.id === id)?.pinned ===
            true,
        )
      }
      renderStatus={(block): ReactNode => (
        <CoworkGroupStatus
          workspaceId={item.id}
          entries={visibleWorkEntries.filter((entry) =>
            block.units.some((unit) => unit.rootId === entry.id),
          )}
        />
      )}
    />
  );
  const renderPinnedGroupHeader = (
    surface: 'pin-top' | 'pin-bottom',
  ): ReactNode => {
    const group = selectedBlock?.group;
    if (!group || (group.labelHidden && !group.collapsed)) return null;
    return (
      <div
        className="relative pointer-events-none"
        inert
        data-testid={`sidebar-item-group-header-frame-${surface}`}
      >
        <SidebarGroupStrip color={sidebarItemGroupColor(group.color)} />
        <SidebarItemGroupHeader
          group={group}
          status={
            <CoworkGroupStatus
              workspaceId={item.id}
              entries={visibleWorkEntries.filter((entry) =>
                selectedBlock.units.some((unit) => unit.rootId === entry.id),
              )}
            />
          }
          count={selectedBlock.units.length}
          unitLabel={unitLabel}
          testIdSuffix={`-${surface}`}
          contentId={`${item.id}-${group.id}-${surface}`}
          onToggle={(): void => undefined}
          onCreate={(): void => undefined}
          onMenu={(): void => undefined}
        />
      </div>
    );
  };
  const renderWorkspaceHeader = (
    surface: 'flow' | 'sticky-slot' | 'pin-top' | 'pin-bottom',
  ): JSX.Element => {
    const isFlow = surface === 'flow';
    const isPinCopy = surface === 'pin-top' || surface === 'pin-bottom';
    // Non-flow copies (slot or selected-item pin) suffix their automation ids.
    const testIdSuffix = isFlow ? '' : `-${surface}`;
    return (
      <SidebarCoworkHeader
        dragging={workspaceHeaderDragging}
        ref={isFlow ? setNodeRef : undefined}
        style={workspaceHeaderStyle}
        data-sidebar-workspace-sortable-header={isPinCopy ? undefined : item.id}
        data-sidebar-workspace-source-dragging={
          !isPinCopy && workspaceHeaderDragging ? 'true' : undefined
        }
        data-testid={`sidebar-cowork-project-${item.id}-header${testIdSuffix}`}
        onPointerDownCapture={
          isPinCopy ? undefined : selectWorkspaceHeaderDragNode
        }
        onPointerDown={isPinCopy ? undefined : handleWorkspaceHeaderPointerDown}
        onFocusCapture={
          isPinCopy
            ? undefined
            : (event): void => setNodeRef(event.currentTarget)
        }
        // The post-drag click-suppression guard stays off pin copies: they
        // never start drags, and the guard can only be cleared by a fresh
        // pointer-down on a drag surface — an armed guard would otherwise
        // silently swallow the pinned header's next collapse-toggle click.
        onClickCapture={
          isPinCopy ? undefined : handleWorkspaceHeaderClickCapture
        }
        onKeyDownCapture={
          isPinCopy ? undefined : handleWorkspaceHeaderKeyDownCapture
        }
        onClick={handleHeaderBackgroundClick}
        onContextMenu={(event): void => {
          event.preventDefault();
          openContextMenu(event.currentTarget, event.clientX, event.clientY);
        }}
        tabIndex={-1}
      >
        {/* The icon doubles as the disclosure affordance: at rest only the
            icon is visible (no chevron in the default state), and hovering or
            focusing the row swaps it for the collapse chevron in place. A
            plain click on the handle toggles; dragging (≥6px) still reorders,
            and a post-drag click is suppressed by the header click-capture. */}
        {disableDrag || isPinCopy ? (
          <WorkspaceIconSlot aria-hidden="true">
            <WorkspaceIconDisclosureSwap
              collapsed={!expanded}
              testIdSuffix={testIdSuffix}
            >
              <ProjectIcon
                workspaceId={item.id}
                kind="cowork"
                color={item.color}
                testIdSuffix={testIdSuffix}
              />
            </WorkspaceIconDisclosureSwap>
          </WorkspaceIconSlot>
        ) : (
          <ControlButton
            type="button"
            aria-label={`Reorder ${item.name}`}
            data-workspace-drag-activator="icon"
            data-testid={`sidebar-cowork-project-${item.id}-drag-handle${testIdSuffix}`}
            presentation="workspace-drag-handle"
            appearance={{ mark: 'icon' }}
            {...attributes}
            {...listeners}
          >
            <WorkspaceIconDisclosureSwap
              collapsed={!expanded}
              testIdSuffix={testIdSuffix}
            >
              <ProjectIcon
                workspaceId={item.id}
                kind="cowork"
                color={item.color}
                testIdSuffix={testIdSuffix}
              />
            </WorkspaceIconDisclosureSwap>
          </ControlButton>
        )}

        <ControlButton
          type="button"
          onClick={handleToggleExpanded}
          aria-expanded={expanded}
          aria-label={`${expanded ? 'Collapse' : 'Expand'} ${item.name}${item.pinned === true ? ', Pinned' : ''}${loadFailed ? ", Couldn't load" : ''}`}
          data-workspace-drag-activator="label"
          data-testid={`sidebar-cowork-project-${item.id}-toggle${testIdSuffix}`}
          presentation="workspace-header-primary"
          appearance={{
            defersPointerHoverActions: true,
            deferredControlCount: 3,
          }}
        >
          <span
            className={`${POSTHOG_REPLAY_MASK_CLASS} min-w-0 truncate-fade text-s font-normal leading-snug`}
            title={item.name}
          >
            {item.name}
          </span>
        </ControlButton>

        {loadFailed && (
          <div
            className="flex shrink-0 items-center gap-1.5 pr-1.5 text-xs"
            data-testid={`sidebar-cowork-project-${item.id}-load-failed${testIdSuffix}`}
          >
            <span className="fg-secondary">Couldn't load</span>
            <Button
              variant="link"
              disabled={reloadingProjects}
              aria-label={`Reload ${item.name}`}
              data-testid={`sidebar-cowork-project-${item.id}-reload${testIdSuffix}`}
              onClick={(event): void => {
                // The header's background click toggles the row.
                event.stopPropagation();
                reloadProjects();
              }}
            >
              {reloadingProjects ? 'Reloading…' : 'Reload'}
            </Button>
          </div>
        )}

        {item.pinned === true && (
          // Hidden while the hover actions overlay its pixels, like the
          // code project header's pin.
          <div className="pr-1.5 empty:hidden">
            <SidebarPinnedBadge
              testId={`sidebar-cowork-project-${item.id}-pinned${testIdSuffix}`}
              hideOnCoarsePointer
            />
          </div>
        )}

        {/* Inert at rest so the whole row still reads as one hover target,
            then pointer-interactive once revealed so presses that land in
            the gaps around the controls cannot fall through to the toggle
            button beneath. `right-0 pr-1` keeps the icons where `right-1`
            put them while extending the hit area to the row edge. */}
        <div
          data-workspace-header-actions="true"
          className="pointer-events-none absolute inset-y-0 right-0 flex items-center pr-0.5 group-hover/sidebar-item:pointer-events-auto group-focus-within/sidebar-item:pointer-events-auto"
        >
          <RailIconButton
            icon={SettingsIcon}
            onClick={() => openWorkspaceSettingsModal({ workspaceId: item.id })}
            aria-label="Settings"
            data-testid={`sidebar-cowork-project-${item.id}-settings${testIdSuffix}`}
            tooltipLabel="Settings"
            revealOnItemHover
          />
          <RailIconButton
            icon={MoreHorizontalIcon}
            onClick={(event): void => {
              const rect = event.currentTarget.getBoundingClientRect();
              openContextMenu(event.currentTarget, rect.left, rect.bottom);
            }}
            aria-label={`More actions for ${item.name}`}
            aria-haspopup="menu"
            tooltipLabel="More actions"
            data-testid={`sidebar-cowork-project-${item.id}-options${testIdSuffix}`}
            revealOnItemHover
          />
          <RailIconButton
            icon={PlusMediumIcon}
            onClick={handleNewWorkEntry}
            aria-label={`New task in ${item.name}`}
            title="New task"
            data-testid={`sidebar-cowork-project-${item.id}-new-chat${testIdSuffix}`}
            revealOnItemHover
          />
        </div>
      </SidebarCoworkHeader>
    );
  };

  // The rows on screen, in order, for the bulk selection: rows past the cap
  // or inside a collapsed group are not rendered, so ranges and select-all
  // never reach them.
  const renderedHoistedForSelection: readonly HoistedDesktopPinnedChat[] =
    workEntryMultiSelect === undefined
      ? []
      : expanded && listsContent
        ? hoistedChats
        : !expanded && activeSelectedHoisted !== undefined
          ? [activeSelectedHoisted]
          : [];
  const renderedEntryIds: readonly string[] =
    workEntryMultiSelect === undefined
      ? []
      : expanded && listsContent
        ? cappedBlocks.visible.flatMap((block) => block.visibleItemIds)
        : !expanded &&
            activeSelectedHoisted === undefined &&
            selectedEntry !== undefined
          ? [selectedEntry.id]
          : [];
  const hoistedSelectionRows: SidebarSelectionRow[] =
    workEntryMultiSelect === undefined
      ? []
      : renderedHoistedForSelection.map((hoisted) => ({
          key: workEntryRowKey(hoisted.workspace.id, hoisted.entry.id),
          kind: 'work-entry',
          selectable:
            workEntryMultiSelect.isSelectable(hoisted.workspace.id) &&
            !removingHoistedKeys.has(hoisted.hoistedKey),
          label: hoisted.entry.title,
          projectName: hoisted.workspace.name,
          open: activeSelectedHoisted?.hoistedKey === hoisted.hoistedKey,
        }));
  const unpinnedSelectionRows: SidebarSelectionRow[] = renderedEntryIds.flatMap(
    (id): SidebarSelectionRow[] => {
      const entry = visibleWorkEntries.find((candidate) => candidate.id === id);
      return entry === undefined || workEntryMultiSelect === undefined
        ? []
        : [
            {
              key: workEntryRowKey(item.id, id),
              kind: 'work-entry',
              selectable:
                workEntryMultiSelect.isSelectable(item.id) &&
                !removingEntryIds.has(id),
              label: entry.title,
              projectName: item.name,
              open: id === selectedEntryId,
            },
          ];
    },
  );
  const selectionRows: SidebarSelectionRow[] = [
    ...hoistedSelectionRows,
    ...unpinnedSelectionRows,
  ];

  return (
    <SidebarWorkspaceFrame
      ref={(node): void => {
        workspaceRootRef.current = node;
        setWorkspaceRoot(node);
      }}
      spacing={
        hasFollowingWorkspace
          ? showsExpandedContent || showsCollapsedSelectedEntry
            ? 'expanded'
            : 'compact'
          : 'none'
      }
      data-workspace-expanded={
        excludeFromWorkspaceList === true
          ? undefined
          : expanded
            ? 'true'
            : 'false'
      }
      data-sidebar-workspace-id={
        excludeFromWorkspaceList === true ? undefined : item.id
      }
      data-testid={`sidebar-cowork-project-${item.id}`}
      data-onboarding-anchor={isTourAnchor ? 'sidebar-chat' : undefined}
    >
      {workEntryMultiSelect !== undefined && (
        <SidebarSelectionRowsReporter
          listId={item.id}
          rows={selectionRows}
          onRowsChange={workEntryMultiSelect.onRowsChange}
        />
      )}
      {workspaceDropIndicatorPosition && (
        <SidebarDropLine
          variant="workspace"
          position={workspaceDropIndicatorPosition}
          data-drop-position={workspaceDropIndicatorPosition}
          data-testid="workspace-drop-indicator"
        />
      )}
      {/* Matches the code-workspace `SidebarSection` header treatment
          (`sidebar-workspace-sticky-header z-30 bg-sidebar`): each header
          pins below the sticky controls group while its own list scrolls —
          cowork rows must not behave differently from git projects in the
          unified list. */}
      {!hideWorkspaceHeader && (
        <Surface
          variant="rail"
          data-sidebar-workspace-header=""
          className="z-30"
        >
          {renderWorkspaceHeader('flow')}
        </Surface>
      )}

      {/* Collapse exception: the active work entry row stays rendered, stuck
          directly under the collapsed header. The wrapper carries
          `data-sidebar-folder-content` so AppSidebar's rail-layout cache
          still resolves it as this header's rows surface. */}
      {showsCollapsedSelectedEntry && (
        <div
          className="mt-px"
          data-sidebar-folder-content="cowork-workspace-collapsed-selected"
          data-testid={`sidebar-cowork-project-${item.id}-collapsed-selected`}
        >
          {activeSelectedHoisted !== undefined ? (
            <div
              className="relative min-w-0"
              ref={(element): void => {
                const previous = collapsedHoistedElementRef.current;
                if (previous) {
                  registerHoistedElement(previous.key, null, previous.element);
                }
                if (element) {
                  collapsedHoistedElementRef.current = {
                    key: activeSelectedHoisted.hoistedKey,
                    element,
                  };
                  registerHoistedElement(
                    activeSelectedHoisted.hoistedKey,
                    element,
                    null,
                  );
                } else {
                  collapsedHoistedElementRef.current = null;
                }
              }}
            >
              {renderHoistedEntry(activeSelectedHoisted)}
            </div>
          ) : selectedEntry !== undefined ? (
            selectedBlock?.group ? (
              renderBlocks(
                [{ ...selectedBlock, visibleItemIds: [selectedEntry.id] }],
                false,
              )
            ) : (
              renderEntry(selectedEntry.id)
            )
          ) : null}
        </div>
      )}

      {showsNoneFound && (
        <div className="mt-px">
          <SidebarNoneFoundRow
            data-testid={`sidebar-cowork-project-${item.id}-empty`}
            labelTestId={`sidebar-cowork-project-${item.id}-empty-label`}
            label={emptyLabel}
          />
        </div>
      )}

      {listsContent && (
        <SidebarFadePresence
          open={expanded}
          className="mt-px"
          data-sidebar-folder-content="cowork-workspace"
        >
          <div className="flex flex-col gap-px">
            {hoistedChats.length > 0 && (
              <HoistedPinnedChatsList
                itemIds={hoistedChats.map((hoisted) => hoisted.hoistedKey)}
                sortable={
                  entrySortMode === 'manual' &&
                  pinnedChatsContextKey !== undefined &&
                  workEntryMultiSelect?.selectMode !== true &&
                  workEntryMultiSelect?.selection.active !== true
                }
                onReorder={
                  pinnedChatsContextKey !== undefined
                    ? (nextIds): void => {
                        void desktopSidebarSectionsStore.setPinnedChatOrder(
                          pinnedChatsContextKey,
                          nextIds,
                        );
                      }
                    : undefined
                }
                onItemElement={registerHoistedElement}
                renderItem={(id): ReactNode => {
                  const hoisted = hoistedByKey.get(id);
                  return hoisted ? renderHoistedEntry(hoisted) : null;
                }}
              />
            )}
            {cappedBlocks.visible.length > 0 &&
              renderBlocks(
                cappedBlocks.visible,
                workEntryMultiSelect?.selectMode !== true,
              )}
          </div>
          {/* One More row: the chats past the cap and the archived and
              deleted ones, all on the More page. */}
          <MoreRow
            count={
              // A chat being archived or deleted counts once, as the
              // removal, even before it leaves the live list.
              earlierChats.filter(
                (chat) =>
                  !pendingArchivedEntries.some(
                    (entry) => entry.containerId === chat.id,
                  ) && !archivedEntries.some((entry) => entry.id === chat.id),
              ).length +
              archivedChats.length +
              archivedEntries.length +
              pendingArchivedEntries.length
            }
            selected={
              morePageShown ||
              // The legacy single-chat archive belongs to the active project.
              (isActiveOnChatPage && archiveOverlayChatId !== null)
            }
            onOpen={handleOpenArchivedOverview}
            testId={`sidebar-cowork-project-${item.id}-archived-link`}
          />
        </SidebarFadePresence>
      )}

      {contextMenu && workspaceRootRef.current?.ownerDocument.body && (
        <>
          <MenuPointAnchor
            ref={contextMenuAnchorRef}
            x={contextMenu.x}
            y={contextMenu.y}
            ownerDocument={workspaceRootRef.current.ownerDocument}
            data-testid="workspace-session-context-menu-anchor"
          />
          <Menu
            open
            onOpenChange={(open): void => {
              if (!open) setContextMenu(null);
            }}
            anchorRef={contextMenuAnchorRef}
            returnFocusRef={contextMenuReturnFocusRef}
            placement="bottom-left"
            className="w-45"
            aria-label="Project actions"
            data-testid="workspace-session-context-menu"
            onContextMenu={(event): void => event.preventDefault()}
          >
            <ActionMenuRowStyle>
              <ActionMenuItems
                items={coworkProjectMenuItems({
                  pinned: item.pinned === true,
                  onTogglePin: (pinned): void => {
                    void setWorkspacePinned(item.id, pinned);
                  },
                  onOpenSettings: (): void => {
                    openWorkspaceSettingsModal({ workspaceId: item.id });
                  },
                  onShareTemplate: (): void => {
                    openWorkspaceSettingsModal({
                      workspaceId: item.id,
                      initialTab: 'share',
                    });
                  },
                  onImportSession: (): void => {
                    useCloudConnectGateStore
                      .getState()
                      .requestConnect({}, () => {
                        openImportSessionModal(item.id);
                      });
                  },
                  onMoveToOrganization: onMoveToOrganizationRequested
                    ? (): void => onMoveToOrganizationRequested(item.id)
                    : undefined,
                })}
                onSelect={runContextMenuAction}
              />
              {/* Unpin each Bot pinned here, while Bots show (CAN-8938). */}
              <DesktopBotsProjectUnpinMenuItems
                projectId={item.id}
                onSelect={runContextMenuAction}
              />
              {/* Sorting is a pick of one mode, not a command: it stays a
                    labelled group of checked choices below the actions. */}
              <SidebarSortMenuItems
                mode={entrySortMode}
                testIdPrefix="workspace-item-sort"
                label="Sort tasks by"
                onSelect={(mode): void => {
                  setContextMenu(null);
                  void setWorkspaceItemSortMode(item.id, mode);
                }}
              />
            </ActionMenuRowStyle>
          </Menu>
        </>
      )}
      {!hideWorkspaceHeader &&
        stickySlotHost &&
        createPortal(renderWorkspaceHeader('sticky-slot'), stickySlotHost)}
      {selectedEntryRendered && chatsPinHosts && (
        <>
          {createPortal(
            renderPinnedSelectedEntryRow('pin-top'),
            chatsPinHosts.top,
          )}
          {createPortal(
            renderPinnedSelectedEntryRow('pin-bottom'),
            chatsPinHosts.bottomRow,
          )}
        </>
      )}
      {selectedEntryRendered && selectedPinHosts && (
        <>
          {!hideWorkspaceHeader &&
            createPortal(
              renderWorkspaceHeader('pin-top'),
              selectedPinHosts.topHeader,
            )}
          {selectedPinHosts.topGroupHeader &&
            createPortal(
              renderPinnedGroupHeader('pin-top'),
              selectedPinHosts.topGroupHeader,
            )}
          {createPortal(
            renderPinnedSelectedEntryRow('pin-top'),
            selectedPinHosts.topRow,
          )}
          {!hideWorkspaceHeader &&
            createPortal(
              renderWorkspaceHeader('pin-bottom'),
              selectedPinHosts.bottomHeader,
            )}
          {selectedPinHosts.bottomGroupHeader &&
            createPortal(
              renderPinnedGroupHeader('pin-bottom'),
              selectedPinHosts.bottomGroupHeader,
            )}
          {createPortal(
            renderPinnedSelectedEntryRow('pin-bottom'),
            selectedPinHosts.bottomRow,
          )}
        </>
      )}
      {hoistedGroupEditor !== null &&
        ((): ReactNode => {
          const editorGroups =
            allGroupsByScope[
              sidebarItemGroupScopeKey({
                workspaceLocalId: hoistedGroupEditor.workspaceId,
              })
            ] ?? [];
          const editorGroup = editorGroups.find(
            (group) => group.id === hoistedGroupEditor.groupId,
          );
          if (!editorGroup) return null;
          const commands = groupCommandsForWorkspace(
            hoistedGroupEditor.workspaceId,
          );
          if (!commands.update) return null;
          return (
            <SidebarItemGroupEditor
              key={editorGroup.id}
              group={editorGroup}
              groups={editorGroups}
              anchorRef={hoistedEditorAnchorRef}
              returnFocusRef={hoistedEditorReturnFocusRef}
              onClose={(): void => setHoistedGroupEditor(null)}
              onSave={(patch) => commands.update?.(editorGroup.id, patch)}
            />
          );
        })()}
    </SidebarWorkspaceFrame>
  );
}

export const SidebarCoworkWorkspaceRow = memo(SidebarCoworkWorkspaceRowImpl);
