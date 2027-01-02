'use client';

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
import { shownPanelLayout, type IsPanelTabHidden } from './shown-panel-layout';
import {
  isUngroupedTerminal,
  useTerminalStore,
} from '@canopy/app-state/terminal';

export interface PanelTabContextMenuTarget {
  readonly groupId: string;
  readonly panelId: string;
  readonly x: number;
  readonly y: number;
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
  layoutKey: string;
  target: PanelTabContextMenuTarget;
  isTabHidden?: IsPanelTabHidden;
  onClose: () => void;
  ownerDocument?: Document;
  onShareSession?: (chatTabId: string, ownerDocument?: Document) => void;
  canShareSession?: (chatTabId: string) => boolean;
  onExportSession?: (chatTabId: string, ownerDocument?: Document) => void;
  onRenameChat?: (chatTabId: string, ownerDocument?: Document) => void;
  canRenameChat?: (chatTabId: string) => boolean;
  onRenameTerminal?: (terminalId: string, ownerDocument?: Document) => void;
  getChatReadState?: (chatTabId: string) => 'read' | 'unread' | undefined;
  onSetChatUnread?: (chatTabId: string, unread: boolean) => void;
  onNewWindow?: (groupId: string, panelId: string) => void;
  canOpenInNewWindow?: (kind: string) => boolean;
  onCloseTab?: ClosePanelTab;
  onCloseTabs?: ClosePanelTabs;
  canCloseTab?: (tab: PanelTabModel) => boolean;
  canBatchCloseTab?: (tab: PanelTabModel) => boolean;
  onCopyFilePath?: (absolutePath: string) => void;
  onCopyRelativeFilePath?: (absolutePath: string) => void;
  onOpenFileInFileManager?: (absolutePath: string) => void;
  resolveFileTabPath?: (fileTabId: string) => string | undefined;
  openInFileManagerLabel?: string;
  getStartPageMenuState?: (
    tab: PanelTabModel,
  ) => { isStartPage: boolean } | null;
  onToggleStartPage?: (tab: PanelTabModel) => void;
  layoutLocked?: boolean;
  tabStyle?: PanelTabStyle;
  fileActionsFirst?: boolean;
  getArchiveAction?: (
    tab: PanelTabModel,
  ) => { readonly label: string; readonly onSelect: () => void } | undefined;
  getLeadingActions?: (tab: PanelTabModel) => readonly TabContextMenuItem[];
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
  isTabHidden,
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
  const closeOnly = layoutLocked && tabStyle !== 'fill';
  const savedViewModel = usePanelLayoutViewModel(layoutKey);
  const viewModel =
    savedViewModel === null
      ? null
      : shownPanelLayout(savedViewModel, isTabHidden);
  const group = viewModel?.groups.find(
    (candidate) => candidate.groupId === target.groupId,
  );
  const tab = group?.tabs.find(
    (candidate) => candidate.panelId === target.panelId,
  );
  if (!group || !tab) return null;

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
  const fileFirstGroups: TabContextMenuItem[][] | undefined =
    fileActionsFirst && filePath && !closeOnly
      ? [
          present([openInFileManagerItem, copyPathItem]),
          present([pinItem, newWindowItem]),
          startPageItems,
          closeRows,
        ]
      : undefined;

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
