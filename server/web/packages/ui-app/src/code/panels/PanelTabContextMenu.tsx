'use client';

/**
 * The tab menu acts on the clicked tab. New window here detaches one tab
 * from a multi-tab group. The tab bar moves the entire group.
 *
 * Aux-window correctness: `ownerDocument` is threaded through to
 * {@link TabContextMenu} so a right-click inside a pulled-out window opens
 * and positions the menu in THAT window's document, not the main one.
 *
 * Host seam: tab closing defaults to the raw layout-store `closeTab` /
 * `closeTabs` actions; hosts whose panels carry bound sessions (desktop chat
 * ⇄ panel sync) inject sync-aware closers via `onCloseTab`/`onCloseTabs`.
 */
import { type JSX } from 'react';
import type { PanelTabModel } from '@canopy/ui-shared/panels';
import {
  PanelCloseIcon,
  PanelNewWindowIcon,
  type PanelTabStyle,
} from '@canopy/ui-shared/components/panels';
import {
  TabContextMenu,
  type TabContextMenuItem,
} from '@canopy/ui-shared/components';
import {
  ArchiveIcon,
  CopyIcon,
  DownloadIcon,
  FolderIcon,
  LayoutWindowIcon,
  MailCheckIcon,
  MailIcon,
  PencilIcon,
  PinIcon,
  ShareIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import {
  usePanelLayoutStore,
  usePanelLayoutViewModel,
} from './panel-layout-store';
import {
  isUngroupedTerminal,
  useTerminalStore,
} from '@canopy/app-state/terminal';

export interface PanelTabContextMenuTarget {
  readonly groupId: string;
  readonly panelId: string;
  readonly x: number;
  readonly y: number;
  /**
   * The strip's selection when the tab right-clicked is in one of two or
   * more; the menu then offers rows for the selection instead of the tab.
   */
  readonly selectedPanelIds?: readonly string[];
}

export type ClosePanelTab = (
  layoutKey: string,
  groupId: string,
  panelId: string,
) => void;
export type ClosePanelTabs = (
  layoutKey: string,
  groupId: string,
  panelIds: string[],
) => void;

export interface PanelTabContextMenuProps {
  /** Store layout key the menu's ops dispatch against (main or aux layout). */
  layoutKey: string;
  target: PanelTabContextMenuTarget;
  onClose: () => void;
  /** Owner document for aux windows; defaults to the main renderer document. */
  ownerDocument?: Document;
  /**
   * When provided, chat panels gain a "Share session" scope picker. Omitted
   * by hosts without a worktree scope (e.g. a pulled-out aux window), which
   * simply hide it.
   */
  onShareSession?: (chatTabId: string, ownerDocument?: Document) => void;
  canShareSession?: (chatTabId: string) => boolean;
  /** Opens the secure, one-time session snapshot export confirmation. */
  onExportSession?: (chatTabId: string, ownerDocument?: Document) => void;
  /**
   * Opens the rename dialog for a chat panel. Hosts supply it only when they
   * can persist a chat's custom name; omitted, chat panels offer no Rename.
   */
  onRenameChat?: (chatTabId: string, ownerDocument?: Document) => void;
  /** Whether a chat panel offers Rename (a protected chat does not). */
  canRenameChat?: (chatTabId: string) => boolean;
  /**
   * Opens the rename dialog for a terminal panel. Omitted, terminal panels
   * offer no Rename.
   */
  onRenameTerminal?: (terminalId: string, ownerDocument?: Document) => void;
  /**
   * Current read state of a chat panel, read when the menu opens; undefined
   * where the host has none for that chat, which hides the read item.
   */
  getChatReadState?: (chatTabId: string) => 'read' | 'unread' | undefined;
  /**
   * Marks a chat panel unread (true) or read (false). Omitted, chat panels
   * offer no "Mark as unread" / "Mark as read".
   */
  onSetChatUnread?: (chatTabId: string, unread: boolean) => void;
  /**
   * Opens only the clicked tab in a new auxiliary window. When omitted, the
   * "New window" item is not rendered.
   */
  onNewWindow?: (groupId: string, panelId: string) => void;
  /** App-owned pop-out eligibility check (window-bound tabs return false). */
  canOpenInNewWindow?: (kind: string) => boolean;
  /** Sync-aware single-tab closer; defaults to the raw store `closeTab`. */
  onCloseTab?: ClosePanelTab;
  /** Sync-aware bulk closer; defaults to the raw store `closeTabs`. */
  onCloseTabs?: ClosePanelTabs;
  /**
   * Protected tabs omit Close. Close others skips protected and pinned tabs.
   * If omitted, every tab can be closed individually.
   */
  canCloseTab?: (tab: PanelTabModel) => boolean;
  /**
   * Whether the host's batch close takes a tab (a desktop batch leaves a file
   * with unsaved edits open). The selection rows count only these.
   */
  canBatchCloseTab?: (tab: PanelTabModel) => boolean;
  /** Copies a file panel's bound absolute path to the host clipboard. */
  onCopyFilePath?: (absolutePath: string) => void;
  /** Copies a file panel's path relative to its owning workspace. */
  onCopyRelativeFilePath?: (absolutePath: string) => void;
  /** Reveals a file panel's bound absolute path in the host file manager. */
  onOpenFileInFileManager?: (absolutePath: string) => void;
  /** Resolves legacy/persisted file panels that are bound only by fileTabId. */
  resolveFileTabPath?: (fileTabId: string) => string | undefined;
  /** Host-native label, such as "Open in Finder". */
  openInFileManagerLabel?: string;
  getStartPageMenuState?: (
    tab: PanelTabModel,
  ) => { isStartPage: boolean } | null;
  onToggleStartPage?: (tab: PanelTabModel) => void;
  /**
   * Minimal mode's fixed layout. With classic tabs the menu offers only the
   * eligible single-tab Close or Archive. With `fill` tabs it leaves out
   * New window and keeps the remaining tab actions.
   */
  layoutLocked?: boolean;
  /**
   * The tab bar's style. `fill` (early access) keeps the fuller Minimal-mode
   * menu described under {@link layoutLocked}.
   */
  tabStyle?: PanelTabStyle;
  /**
   * Presentation for hosts in a document-first mode (desktop Work navigation):
   * a file tab's menu starts with the file-manager item, then Copy path, and
   * leaves out Copy relative path. Other tab kinds keep their usual order.
   */
  fileActionsFirst?: boolean;
  /**
   * The tab's archive row, last among the close rows, when the host offers
   * one: a cloud task's own chat tab, which can't close, archives the task
   * (CAN-6511). Absent leaves the menu unchanged.
   */
  getArchiveAction?: (
    tab: PanelTabModel,
  ) => { readonly label: string; readonly onSelect: () => void } | undefined;
  /**
   * Host rows for this tab, in their own group at the top of the menu (the
   * desktop Activity tab's Move to chat). Absent leaves the menu unchanged.
   */
  getLeadingActions?: (tab: PanelTabModel) => readonly TabContextMenuItem[];
  /**
   * Leaves out the tab's close rows (Close, Close others, to the right, to
   * the left, Close all) for a host whose tab closes another way; its
   * archive row stays. Absent leaves the menu unchanged.
   */
  hideCloseItems?: (tab: PanelTabModel) => boolean;
}

const closeTabWithStore: ClosePanelTab = (layoutKey, groupId, panelId) => {
  usePanelLayoutStore.getState().closeTab(layoutKey, groupId, panelId);
};
const closeTabsWithStore: ClosePanelTabs = (layoutKey, groupId, panelIds) => {
  usePanelLayoutStore.getState().closeTabs(layoutKey, groupId, panelIds);
};

export function PanelTabContextMenu({
  layoutKey,
  target,
  onClose,
  ownerDocument,
  onShareSession,
  canShareSession,
  onExportSession,
  onRenameChat,
  canRenameChat,
  onRenameTerminal,
  getChatReadState,
  onSetChatUnread,
  onNewWindow,
  canOpenInNewWindow: canOpenInNewWindowKind,
  onCloseTab = closeTabWithStore,
  onCloseTabs = closeTabsWithStore,
  canCloseTab,
  canBatchCloseTab,
  onCopyFilePath,
  onCopyRelativeFilePath,
  onOpenFileInFileManager,
  resolveFileTabPath,
  openInFileManagerLabel = 'Open in file manager',
  getStartPageMenuState,
  onToggleStartPage,
  layoutLocked = false,
  tabStyle = 'classic',
  fileActionsFirst = false,
  getArchiveAction,
  getLeadingActions,
  hideCloseItems,
}: PanelTabContextMenuProps): JSX.Element | null {
  // Classic tabs in a fixed layout keep only the close rows.
  const closeOnly = layoutLocked && tabStyle !== 'fill';
  const viewModel = usePanelLayoutViewModel(layoutKey);
  const group = viewModel?.groups.find(
    (candidate) => candidate.groupId === target.groupId,
  );
  const tab = group?.tabs.find(
    (candidate) => candidate.panelId === target.panelId,
  );
  if (!group || !tab) return null;

  // Right-clicking a tab in the strip's selection acts on the selection, and
  // only on it while the menu is open: a selected tab closing meanwhile
  // shrinks the rows, never turns them into the tab's own (Close others).
  const selectedTabs = group.tabs.filter((candidate) =>
    target.selectedPanelIds?.includes(candidate.panelId),
  );
  if ((target.selectedPanelIds?.length ?? 0) >= 2) {
    if (selectedTabs.length === 0) return null;
    const closableIds = selectedTabs
      .filter(
        (candidate) =>
          candidate.pinned !== true &&
          (canCloseTab?.(candidate) ?? true) &&
          (canBatchCloseTab?.(candidate) ?? true),
      )
      .map((candidate) => candidate.panelId);
    const unreadChatIds = onSetChatUnread
      ? selectedTabs.flatMap((candidate) => {
          const chatId =
            candidate.kind === 'chat'
              ? candidate.instance?.chatTabId
              : undefined;
          return chatId && getChatReadState?.(chatId) === 'unread'
            ? [chatId]
            : [];
        })
      : [];
    const selectionItems: TabContextMenuItem[] = [
      ...(onSetChatUnread && unreadChatIds.length > 0
        ? [
            {
              key: 'mark-selection-read',
              label: `Mark ${String(unreadChatIds.length)} as read`,
              icon: <MailCheckIcon />,
              testId: 'panel-tab-context-mark-selection-read',
              onSelect: (): void => {
                for (const chatId of unreadChatIds)
                  onSetChatUnread(chatId, false);
              },
            },
          ]
        : []),
      {
        key: 'close-selection',
        label:
          closableIds.length === 1
            ? 'Close 1 tab'
            : `Close ${String(closableIds.length)} tabs`,
        icon: <PanelCloseIcon />,
        testId: 'panel-tab-context-close-selection',
        separatorBefore:
          onSetChatUnread !== undefined && unreadChatIds.length > 0,
        disabled: closableIds.length === 0,
        onSelect: (): void =>
          onCloseTabs(layoutKey, target.groupId, closableIds),
      },
    ];
    return (
      <TabContextMenu
        x={target.x}
        y={target.y}
        items={selectionItems}
        onClose={onClose}
        ownerDocument={ownerDocument}
        dataTestId="panel-tab-context-menu"
      />
    );
  }

  const isPinned = tab.pinned === true;
  const newWindowItem: TabContextMenuItem | undefined =
    !layoutLocked &&
    group.tabs.length > 1 &&
    onNewWindow &&
    (canOpenInNewWindowKind?.(tab.kind) ?? true)
      ? {
          key: 'new-window',
          label: 'New window',
          icon: <PanelNewWindowIcon />,
          testId: 'panel-tab-context-new-window',
          onSelect: (): void => onNewWindow(target.groupId, target.panelId),
        }
      : undefined;

  // A pinned tab can still be closed explicitly. Close others skips pinned
  // and protected peers, and disappears when it would leave everything open.
  const otherIds = closeOnly
    ? []
    : group.tabs
        .filter(
          (candidate) =>
            candidate.panelId !== target.panelId &&
            !candidate.pinned &&
            (canCloseTab?.(candidate) ?? true) &&
            (canBatchCloseTab?.(candidate) ?? true),
        )
        .map((candidate) => candidate.panelId);
  const closeItem: TabContextMenuItem | undefined =
    canCloseTab?.(tab) === false
      ? undefined
      : {
          key: 'close',
          label: 'Close',
          icon: <PanelCloseIcon />,
          testId: 'panel-tab-context-close',
          onSelect: (): void =>
            onCloseTab(layoutKey, target.groupId, target.panelId),
        };
  const closeOthersItem: TabContextMenuItem | undefined =
    otherIds.length > 0
      ? {
          key: 'close-others',
          label: 'Close others',
          icon: <PanelCloseIcon />,
          testId: 'panel-tab-context-close-others',
          onSelect: (): void =>
            onCloseTabs(layoutKey, target.groupId, otherIds),
        }
      : undefined;
  const archiveAction = getArchiveAction?.(tab);
  const archiveItem: TabContextMenuItem | undefined = archiveAction && {
    key: 'archive',
    label: archiveAction.label,
    icon: <ArchiveIcon />,
    testId: 'panel-tab-context-archive',
    onSelect: archiveAction.onSelect,
  };

  const chatTabId = tab.kind === 'chat' ? tab.instance?.chatTabId : undefined;
  const terminalId =
    tab.kind === 'terminal' ? tab.instance?.terminalId : undefined;
  const terminalRenamable =
    terminalId !== undefined &&
    !isUngroupedTerminal(useTerminalStore.getState(), terminalId);
  const rename =
    onRenameChat && chatTabId && (canRenameChat?.(chatTabId) ?? true)
      ? (): void => onRenameChat(chatTabId, ownerDocument)
      : onRenameTerminal && terminalId && terminalRenamable
        ? (): void => onRenameTerminal(terminalId, ownerDocument)
        : undefined;
  const renameItem: TabContextMenuItem | undefined = rename && {
    key: 'rename',
    label: 'Rename…',
    icon: <PencilIcon />,
    testId: 'panel-tab-context-rename',
    onSelect: rename,
  };
  const filePath =
    tab.kind === 'file-diff'
      ? ((tab.instance?.fileTabId
          ? resolveFileTabPath?.(tab.instance.fileTabId)
          : undefined) ?? tab.instance?.filePath)
      : undefined;
  const startPageState = getStartPageMenuState?.(tab);
  // The menu mounts on open, so this reads the state at open time.
  const chatReadState =
    chatTabId && onSetChatUnread ? getChatReadState?.(chatTabId) : undefined;
  const readStateItem: TabContextMenuItem | undefined =
    chatTabId && onSetChatUnread && chatReadState
      ? chatReadState === 'unread'
        ? {
            key: 'mark-read',
            label: 'Mark as read',
            icon: <MailCheckIcon />,
            testId: 'panel-tab-context-mark-read',
            onSelect: (): void => onSetChatUnread(chatTabId, false),
          }
        : {
            key: 'mark-unread',
            label: 'Mark as unread',
            icon: <MailIcon />,
            testId: 'panel-tab-context-mark-unread',
            onSelect: (): void => onSetChatUnread(chatTabId, true),
          }
      : undefined;
  const copyPathItem: TabContextMenuItem | undefined =
    filePath && onCopyFilePath
      ? {
          key: 'copy-path',
          label: 'Copy path',
          icon: <CopyIcon />,
          testId: 'panel-tab-context-copy-path',
          onSelect: (): void => onCopyFilePath(filePath),
        }
      : undefined;
  const copyRelativePathItem: TabContextMenuItem | undefined =
    filePath && onCopyRelativeFilePath
      ? {
          key: 'copy-relative-path',
          label: 'Copy relative path',
          icon: <CopyIcon />,
          testId: 'panel-tab-context-copy-relative-path',
          onSelect: (): void => onCopyRelativeFilePath(filePath),
        }
      : undefined;
  const openInFileManagerItem: TabContextMenuItem | undefined =
    filePath && onOpenFileInFileManager
      ? {
          key: 'open-in-file-manager',
          label: openInFileManagerLabel,
          icon: <FolderIcon />,
          testId: 'panel-tab-context-open-in-file-manager',
          onSelect: (): void => onOpenFileInFileManager(filePath),
        }
      : undefined;
  const present = (
    items: readonly (TabContextMenuItem | undefined)[],
  ): TabContextMenuItem[] =>
    items.filter((item): item is TabContextMenuItem => item !== undefined);
  const closeRows =
    hideCloseItems?.(tab) === true
      ? present([archiveItem])
      : present([closeItem, closeOthersItem, archiveItem]);
  const pinItem: TabContextMenuItem = {
    key: 'pin',
    label: isPinned ? 'Unpin tab' : 'Pin tab',
    icon: <PinIcon />,
    testId: 'panel-tab-context-pin',
    onSelect: (): void => {
      usePanelLayoutStore
        .getState()
        .setTabPinned(layoutKey, target.groupId, target.panelId, !isPinned);
    },
  };
  const startPageItems: TabContextMenuItem[] =
    startPageState && onToggleStartPage
      ? [
          {
            key: 'start-page',
            label: startPageState.isStartPage
              ? 'Remove start page'
              : 'Set as start page',
            icon: <LayoutWindowIcon />,
            testId: 'panel-tab-context-start-page',
            onSelect: (): void => onToggleStartPage(tab),
          },
        ]
      : [];
  // Document-first file menu: reveal and Copy path lead, the developer-only
  // Copy relative path drops out, and the window and close rows stay.
  const fileFirstGroups: TabContextMenuItem[][] | undefined =
    fileActionsFirst && filePath && !closeOnly
      ? [
          present([openInFileManagerItem, copyPathItem]),
          present([pinItem, newWindowItem]),
          startPageItems,
          closeRows,
        ]
      : undefined;

  // Each group starts a new section; empty groups drop out, and the divider
  // goes on the first row of every group after the first.
  // Close rows only, as fill tabs in a fixed layout offer them: Close,
  // Close others, to the right and to the left (never Close all, which a
  // fixed group refuses), then the host's archive row.
  const groups: TabContextMenuItem[][] = closeOnly
    ? [closeRows]
    : (fileFirstGroups ?? [
        present([pinItem, renameItem, readStateItem, newWindowItem]),
        chatTabId
          ? [
              ...(onShareSession && (canShareSession?.(chatTabId) ?? true)
                ? [
                    {
                      key: 'share-session',
                      label: 'Share session',
                      icon: <ShareIcon />,
                      testId: 'panel-tab-context-share-run',
                      onSelect: (): void =>
                        onShareSession(chatTabId, ownerDocument),
                    },
                  ]
                : []),
              ...(onExportSession
                ? [
                    {
                      key: 'export-session',
                      label: 'Export session',
                      icon: <DownloadIcon />,
                      testId: 'panel-tab-context-export-session',
                      onSelect: (): void =>
                        onExportSession(chatTabId, ownerDocument),
                    },
                  ]
                : []),
            ]
          : [],
        present([copyPathItem, copyRelativePathItem, openInFileManagerItem]),
        startPageItems,
        closeRows,
      ]);
  const items: TabContextMenuItem[] = [
    [...(getLeadingActions?.(tab) ?? [])],
    ...groups,
  ]
    .filter((group) => group.length > 0)
    .flatMap((group, groupIndex) =>
      group.map((item, index) =>
        index === 0 && groupIndex > 0
          ? { ...item, separatorBefore: true }
          : item,
      ),
    );

  return (
    <TabContextMenu
      x={target.x}
      y={target.y}
      items={items}
      onClose={onClose}
      ownerDocument={ownerDocument}
      dataTestId="panel-tab-context-menu"
    />
  );
}
