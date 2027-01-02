'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import type { PanelKind } from '@canopy/protocol';
import {
  PanelGridHost,
  PanelGridLoadingCard,
  type PanelTabBarAddTab,
  type PanelTabBarProps,
  type PanelTabStyle,
} from '@canopy/ui-shared/components/panels';
import {
  type PanelContentProps,
  type PanelGroupModel,
  type PanelIntentCallbacks,
  type PanelTabModel,
} from '@canopy/ui-shared/panels';
import {
  canOpenFirstChatPanel,
  makeWorktreePanelKey,
  readPanelGroupRevealState,
  usePanelGridController,
  usePanelLayoutStore,
  usePanelLayoutViewModel,
} from './panel-layout-store';
import { registerPanelTabSelectionHandler } from './panel-tab-selection';
import {
  PanelHostContext,
  PanelWorktreeContext,
  type PanelHostState,
} from './panel-contexts';
import {
  acquirePanelContentElement,
  PanelContentRoot,
} from './PanelContentRoot';
import type { AppErrorBoundaryHost } from '../../feedback/AppErrorBoundary';
import {
  PanelTabContextMenu,
  type ClosePanelTab,
  type ClosePanelTabs,
  type PanelTabContextMenuProps,
  type PanelTabContextMenuTarget,
} from './PanelTabContextMenu';
import {
  savedTabIndex,
  shownPanelLayout,
  type IsPanelTabHidden,
} from './shown-panel-layout';
import { splitGroupMovingActiveTab } from './split-active-tab';

export interface PanelAddTabMenuRenderProps {
  readonly opensChatPanel?: boolean;
  readonly groupId: string;
  readonly worktreeKey: string;
  readonly excludeKinds?: readonly PanelKind[];
  readonly onSelect: (
    kind: PanelKind,
    opts?: {
      readonly instance?: Readonly<Record<string, string>>;
      readonly title?: string;
    },
  ) => void;
  readonly onClose: () => void;
}

export interface PanelGridSurfaceServices {
  renderPanelContent: (props: PanelContentProps) => ReactNode;
  panelErrorHost?: AppErrorBoundaryHost;
  renderTabIcon: (tab: PanelTabModel) => ReactNode;
  renderCollapsedTabIcon: (tab: PanelTabModel) => ReactNode;
  renderTabLabel: (tab: PanelTabModel) => ReactNode;
  onTabIntent?: PanelTabBarProps['onTabIntent'];
  getTabTitle: (tab: PanelTabModel) => string;
  isTabTitlePrivate?: (tab: PanelTabModel) => boolean;
  renderTabAccessibleStatus?: (tab: PanelTabModel) => ReactNode;
  renderTabTooltip: (tab: PanelTabModel) => ReactNode | null;
  renderTabHoverCard?: (tab: PanelTabModel) => ReactNode | null;
  renderTabTrailing: (tab: PanelTabModel) => ReactNode;
  getTabAction?: PanelTabBarProps['getTabAction'];
  isTabHidden?: IsPanelTabHidden;
  getStartPageMenuState?: (
    tab: PanelTabModel,
  ) => { isStartPage: boolean } | null;
  onToggleStartPage?: (tab: PanelTabModel) => void;
  canCloseTab?: (tab: PanelTabModel) => boolean;
  canDragTab?: (tab: PanelTabModel) => boolean;
  canPopOutPanel?: (kind: string) => boolean;
  ensureLayout: (worktreeKey: string) => Promise<void>;
  disposeLayoutHydration?: (worktreeKey: string) => void;
  onSurfaceInit?: (worktreeKey: string) => (() => void) | undefined;
  activateBoundBrowserPanel: (
    projectId: string,
    worktreeId: string,
    groupId: string | null,
    panelId?: string,
  ) => void;
  onSelectPanel?: (layoutKey: string, groupId: string, panelId: string) => void;
  onExpandGroup?: (
    layoutKey: string,
    groupId: string,
    panelId?: string,
  ) => void;
  onBrowserViewBoundsInvalidated: () => void;
  onPopOutGroup: (layoutKey: string, groupId: string) => void;
  onPopOutPanel?: (layoutKey: string, groupId: string, panelId: string) => void;
  onCloseTab: ClosePanelTab;
  onCloseGroup?: (layoutKey: string, groupId: string) => void;
  onCloseTabs: ClosePanelTabs;
  canBatchCloseTab?: (tab: PanelTabModel) => boolean;
  onCopyFilePath?: (absolutePath: string) => void;
  onCopyRelativeFilePath?: (absolutePath: string) => void;
  onOpenFileInFileManager?: (absolutePath: string) => void;
  resolveFileTabPath?: (fileTabId: string) => string | undefined;
  openInFileManagerLabel?: string;
  fileActionsFirst?: boolean;
  onShareSession?: (chatTabId: string, ownerDocument?: Document) => void;
  canShareSession?: (chatTabId: string) => boolean;
  onExportSession?: (chatTabId: string, ownerDocument?: Document) => void;
  onRenameChat?: (chatTabId: string, ownerDocument?: Document) => void;
  canRenameChat?: (chatTabId: string) => boolean;
  onRenameTerminal?: (terminalId: string, ownerDocument?: Document) => void;
  getChatReadState?: (chatTabId: string) => 'read' | 'unread' | undefined;
  getTabArchiveAction?: PanelTabContextMenuProps['getArchiveAction'];
  getTabLeadingActions?: PanelTabContextMenuProps['getLeadingActions'];
  hideTabCloseItems?: PanelTabContextMenuProps['hideCloseItems'];
  onSetChatUnread?: (chatTabId: string, unread: boolean) => void;
  renderAddTabMenu: (props: PanelAddTabMenuRenderProps) => ReactNode;
  hideAddTab?: boolean;
  onAddTabClick?: (groupId: string) => void;
  onQuickAddPanel?: (kind: 'browser' | 'terminal', groupId: string) => void;
  onNewTabInGroup?: (groupId: string) => void;
  addTabLabel?: string;
  tabStyle?: PanelTabStyle;
  tabStripAccessoryForGroup?: (group: PanelGroupModel) => ReactNode;
  renderTabBarForGroup?: (
    group: PanelGroupModel,
  ) => ((props: PanelTabBarProps) => ReactNode) | undefined;
  emptyContentForGroup?: (
    group: PanelGroupModel,
    actions: PanelEmptyGroupActions,
  ) => ReactNode;
}

export interface PanelEmptyGroupActions {
  readonly addTab: (
    kind: PanelKind,
    opts?: {
      readonly instance?: Readonly<Record<string, string>>;
      readonly title?: string;
    },
  ) => void;
  readonly openAddMenu: () => void;
  readonly addMenu?: ReactNode;
}

export interface PanelGridSurfaceProps {
  projectId: string;
  worktreeId: string;
  hostState: PanelHostState;
  includeAuxWindowContent?: boolean;
  addMenuExcludeKinds?: readonly PanelKind[];
  auxLayoutKeys?: readonly string[];
  services: PanelGridSurfaceServices;
  fixedTopology?: boolean;
  fixedTopologyChromeForGroup?: (
    group: PanelGroupModel,
  ) => { hideLabel: string } | undefined;
  loadingFallback?: ReactNode;
}

function deferHiddenPanelContent(kind: string): boolean {
  return kind === 'chat' || kind === 'new-tab';
}

export function PanelGridSurface({
  projectId,
  worktreeId,
  hostState,
  includeAuxWindowContent = true,
  addMenuExcludeKinds,
  auxLayoutKeys = [],
  services,
  fixedTopology = false,
  fixedTopologyChromeForGroup,
  loadingFallback = <PanelGridLoadingCard />,
}: PanelGridSurfaceProps): JSX.Element {
  const worktreeKey = makeWorktreePanelKey(projectId, worktreeId);
  const {
    renderPanelContent,
    renderTabIcon,
    renderCollapsedTabIcon,
    renderTabLabel,
    onTabIntent,
    getTabTitle,
    isTabTitlePrivate,
    renderTabAccessibleStatus,
    renderTabTooltip,
    renderTabHoverCard,
    renderTabTrailing,
    getTabAction,
    isTabHidden,
    getStartPageMenuState,
    onToggleStartPage,
    canCloseTab,
    canDragTab,
    canPopOutPanel,
    ensureLayout,
    disposeLayoutHydration,
    onSurfaceInit,
    activateBoundBrowserPanel,
    onSelectPanel,
    onExpandGroup,
    onBrowserViewBoundsInvalidated,
    onPopOutGroup,
    onPopOutPanel,
    onCloseTab,
    onCloseGroup,
    onCloseTabs,
    canBatchCloseTab,
    onCopyFilePath,
    onCopyRelativeFilePath,
    onOpenFileInFileManager,
    resolveFileTabPath,
    openInFileManagerLabel,
    fileActionsFirst,
    onShareSession,
    canShareSession,
    onExportSession,
    onRenameChat,
    canRenameChat,
    onRenameTerminal,
    getTabArchiveAction,
    getTabLeadingActions,
    hideTabCloseItems,
    getChatReadState,
    onSetChatUnread,
    renderAddTabMenu,
    hideAddTab = false,
    tabStripAccessoryForGroup,
    renderTabBarForGroup,
    emptyContentForGroup,
    onAddTabClick,
    onQuickAddPanel,
    onNewTabInGroup,
    addTabLabel,
    tabStyle,
  } = services;

  useEffect(() => {
    const dispose = onSurfaceInit?.(worktreeKey);
    void ensureLayout(worktreeKey);
    return (): void => {
      dispose?.();
      disposeLayoutHydration?.(worktreeKey);
    };
  }, [disposeLayoutHydration, ensureLayout, onSurfaceInit, worktreeKey]);

  const savedViewModel = usePanelLayoutViewModel(worktreeKey);
  const viewModel = useMemo(
    () =>
      savedViewModel === null
        ? null
        : shownPanelLayout(savedViewModel, isTabHidden),
    [isTabHidden, savedViewModel],
  );
  const controller = usePanelGridController(worktreeKey);
  const ownerSelection = useMemo(
    () => ({ projectId, worktreeId }),
    [projectId, worktreeId],
  );

  useEffect(() => {
    if (controller !== null) {
      onBrowserViewBoundsInvalidated();
    }
  }, [controller, onBrowserViewBoundsInvalidated]);

  const callbacks = useMemo<PanelIntentCallbacks>(() => {
    const store = usePanelLayoutStore.getState;
    const key = worktreeKey;
    const savedIndex = (
      groupId: string,
      panelId: string,
      shownIndex: number,
    ): number =>
      savedTabIndex(
        store().layouts[key]?.groups[groupId]?.tabs ?? [],
        panelId,
        shownIndex,
        isTabHidden,
      );
    return {
      onSelectTab: (groupId, panelId): void => {
        store().selectTab(key, groupId, panelId);
        activateBoundBrowserPanel(projectId, worktreeId, groupId, panelId);
        onSelectPanel?.(key, groupId, panelId);
      },
      onCloseTab: (groupId, panelId): void => {
        onCloseTab(key, groupId, panelId);
      },
      onCloseTabs: (groupId, panelIds): void => {
        onCloseTabs(key, groupId, [...panelIds]);
      },
      ...(canBatchCloseTab ? { canBatchCloseTab } : {}),
      onCloseGroup: (groupId): void => {
        if (fixedTopology) return;
        if (onCloseGroup) {
          onCloseGroup(key, groupId);
          return;
        }
        store().closeGroup(key, groupId);
      },
      onSplitGroup: (groupId, direction): void => {
        if (!fixedTopology)
          splitGroupMovingActiveTab(key, groupId, direction, isTabHidden);
      },
      onMaximizeGroup: (groupId, maximized): void => {
        const before = readPanelGroupRevealState(key, groupId);
        store().maximizeGroup(key, groupId, maximized);
        if (maximized && before.collapsed) {
          onExpandGroup?.(key, groupId, before.activePanelId);
        }
      },
      onCollapseGroup: (groupId, collapsed, options): void => {
        const maximizedGroupId = store().layouts[key]?.maximizedGroupId;
        if (collapsed && maximizedGroupId !== null && maximizedGroupId) {
          store().maximizeGroup(key, maximizedGroupId, false);
        }
        if (collapsed) {
          store().collapseGroup(key, groupId);
          return;
        }
        const before = readPanelGroupRevealState(key, groupId);
        store().expandGroup(key, groupId);
        if (before.collapsed && options?.gesture !== 'move') {
          onExpandGroup?.(key, groupId, before.activePanelId);
        }
      },
      onExpandGroupToTab: (groupId, panelId): void => {
        store().expandGroup(key, groupId, { activatePanelId: panelId });
        activateBoundBrowserPanel(projectId, worktreeId, groupId, panelId);
        onSelectPanel?.(key, groupId, panelId);
      },
      onFocusGroup: (groupId): void => {
        store().focusGroup(key, groupId);
        activateBoundBrowserPanel(projectId, worktreeId, groupId);
      },
      onMoveGroup: (source, target, edge): void => {
        if (!fixedTopology && store().moveGroup(key, source, target, edge))
          activateBoundBrowserPanel(projectId, worktreeId, source);
      },
      onMovePanel: (panelId, targetGroupId, edge, targetIndex): void => {
        if (
          !fixedTopology &&
          store().movePanel(
            key,
            panelId,
            targetGroupId,
            edge,
            targetIndex === undefined
              ? undefined
              : savedIndex(targetGroupId, panelId, targetIndex),
          )
        ) {
          activateBoundBrowserPanel(projectId, worktreeId, null, panelId);
        }
      },
      canDropPanel: (panelId, targetGroupId, edge): boolean =>
        !fixedTopology &&
        store().canMovePanel(key, panelId, targetGroupId, edge),
      onMovePanelToRootEdge: (panelId, edge): void => {
        if (!fixedTopology && store().movePanelToRootEdge(key, panelId, edge)) {
          activateBoundBrowserPanel(projectId, worktreeId, null, panelId);
        }
      },
      canDropPanelAtRootEdge: (panelId, edge): boolean =>
        !fixedTopology && store().canMovePanelToRootEdge(key, panelId, edge),
      onReorderTab: (groupId, panelId, toIndex): void => {
        store().reorderTab(
          key,
          groupId,
          panelId,
          savedIndex(groupId, panelId, toIndex),
        );
      },
      onPopOutGroup: (groupId): void => {
        if (!fixedTopology) onPopOutGroup(key, groupId);
      },
    };
  }, [
    projectId,
    activateBoundBrowserPanel,
    onSelectPanel,
    onExpandGroup,
    fixedTopology,
    onCloseTab,
    onCloseTabs,
    canBatchCloseTab,
    onCloseGroup,
    onPopOutGroup,
    isTabHidden,
    worktreeId,
    worktreeKey,
  ]);

  useEffect(
    () =>
      registerPanelTabSelectionHandler(
        worktreeKey,
        (groupId: string, panelId: string): void => {
          callbacks.onSelectTab(groupId, panelId);
        },
      ),
    [callbacks, worktreeKey],
  );

  const getPanelContentElement = useCallback(
    (contentId: string): HTMLElement | null =>
      acquirePanelContentElement(worktreeKey, contentId),
    [worktreeKey],
  );

  const [addTabMenuGroupId, setAddTabMenuGroupId] = useState<string | null>(
    null,
  );
  const [addTabMenuTrigger, setAddTabMenuTrigger] = useState<
    'tab-bar' | 'empty-content'
  >('tab-bar');

  const [tabContextMenu, setTabContextMenu] =
    useState<PanelTabContextMenuTarget | null>(null);

  useEffect(() => {
    setAddTabMenuGroupId(null);
    setTabContextMenu(null);
  }, [worktreeKey]);

  const handleTabContextMenu = useCallback(
    (
      groupId: string,
      panelId: string,
      clientX: number,
      clientY: number,
      selectedPanelIds?: readonly string[],
    ): void => {
      const tab = viewModel?.groups
        .find((group) => group.groupId === groupId)
        ?.tabs.find((candidate) => candidate.panelId === panelId);
      if (
        fixedTopology &&
        (tab === undefined ||
          (canCloseTab?.(tab) === false &&
            getTabArchiveAction?.(tab) === undefined))
      ) {
        return;
      }
      setTabContextMenu({
        groupId,
        panelId,
        x: clientX,
        y: clientY,
        ...(selectedPanelIds ? { selectedPanelIds } : {}),
      });
    },
    [canCloseTab, fixedTopology, getTabArchiveAction, viewModel],
  );

  const handleCloseTabContextMenu = useCallback((): void => {
    setTabContextMenu(null);
  }, []);

  const handleNewWindow = useCallback(
    (groupId: string, panelId: string): void => {
      onPopOutPanel?.(worktreeKey, groupId, panelId);
    },
    [onPopOutPanel, worktreeKey],
  );

  const handleLayoutGrid = useCallback(
    (width: number, height: number): void => {
      usePanelLayoutStore
        .getState()
        .layoutContainer(worktreeKey, width, height);
    },
    [worktreeKey],
  );

  const handleToggleAddTabMenu = useCallback((groupId: string): void => {
    setAddTabMenuTrigger('tab-bar');
    setAddTabMenuGroupId((current) => (current === groupId ? null : groupId));
  }, []);

  const handleCloseAddTabMenu = useCallback((): void => {
    setAddTabMenuGroupId(null);
  }, []);

  const handleAddTabSelect = useCallback(
    (
      groupId: string,
      kind: PanelKind,
      opts?: {
        readonly instance?: Readonly<Record<string, string>>;
        readonly title?: string;
      },
    ): void => {
      usePanelLayoutStore.getState().addTab(worktreeKey, groupId, kind, {
        ...(opts?.title !== undefined ? { title: opts.title } : {}),
        ...(opts?.instance !== undefined ? { instance: opts.instance } : {}),
      });
      setAddTabMenuGroupId(null);
    },
    [worktreeKey],
  );

  const hostEmptyContentForGroup = useMemo(
    () =>
      emptyContentForGroup === undefined
        ? undefined
        : (group: PanelGroupModel): ReactNode =>
            emptyContentForGroup(group, {
              addTab: (kind, opts): void => {
                handleAddTabSelect(group.groupId, kind, opts);
              },
              openAddMenu: (): void => {
                setAddTabMenuTrigger('empty-content');
                setAddTabMenuGroupId((current) =>
                  current === group.groupId ? null : group.groupId,
                );
              },
              addMenu:
                addTabMenuTrigger === 'empty-content' &&
                addTabMenuGroupId === group.groupId
                  ? renderAddTabMenu({
                      groupId: group.groupId,
                      worktreeKey,
                      ...(addMenuExcludeKinds !== undefined
                        ? { excludeKinds: addMenuExcludeKinds }
                        : {}),
                      onSelect: (kind, opts): void => {
                        handleAddTabSelect(group.groupId, kind, opts);
                      },
                      onClose: handleCloseAddTabMenu,
                    })
                  : undefined,
            }),
    [
      emptyContentForGroup,
      handleAddTabSelect,
      handleCloseAddTabMenu,
      addTabMenuTrigger,
      addTabMenuGroupId,
      addMenuExcludeKinds,
      renderAddTabMenu,
      worktreeKey,
    ],
  );

  const addTabForGroup = useCallback(
    (group: PanelGroupModel): PanelTabBarAddTab | undefined => {
      if (hideAddTab) return undefined;
      const emptyChatGroup =
        group.groupId === 'group-chat' && group.tabs.length === 0;
      const hasChat = group.tabs.some((tab) => tab.kind === 'chat');
      const activeKind = group.tabs.find(
        (tab) => tab.panelId === group.activePanelId,
      )?.kind;
      const supportsQuickAdd =
        onQuickAddPanel !== undefined &&
        (activeKind === 'browser' || activeKind === 'terminal') &&
        !(addMenuExcludeKinds?.includes(activeKind) ?? false);
      const quickAdd =
        supportsQuickAdd &&
        (activeKind === 'browser' || activeKind === 'terminal')
          ? {
              label:
                activeKind === 'browser'
                  ? 'Add another browser'
                  : 'Add another Terminal',
              onQuickAdd: (groupId: string): void =>
                onQuickAddPanel?.(activeKind, groupId),
            }
          : undefined;
      const panelMenu =
        addTabMenuTrigger === 'tab-bar' && addTabMenuGroupId === group.groupId
          ? renderAddTabMenu({
              opensChatPanel: canOpenFirstChatPanel(worktreeKey),
              groupId: group.groupId,
              worktreeKey,
              ...(addMenuExcludeKinds !== undefined
                ? { excludeKinds: addMenuExcludeKinds }
                : {}),
              onSelect: (kind, opts): void => {
                handleAddTabSelect(group.groupId, kind, opts);
              },
              onClose: handleCloseAddTabMenu,
            })
          : undefined;

      if (fixedTopology) {
        if (
          fixedTopologyChromeForGroup?.(group) !== undefined &&
          onNewTabInGroup !== undefined
        ) {
          return { label: 'New tab', onAddTab: onNewTabInGroup };
        }
        if (fixedTopologyChromeForGroup?.(group) !== undefined) {
          return {
            label: 'Add panel',
            onAddTab: handleToggleAddTabMenu,
            hidePrimary: true,
            ...(quickAdd !== undefined ? { quickAdd } : {}),
            addPanel: {
              label: 'Add panel',
              onAddPanel: handleToggleAddTabMenu,
              menu: panelMenu,
            },
          };
        }
        if (
          (!hasChat && !emptyChatGroup) ||
          onAddTabClick === undefined ||
          addMenuExcludeKinds?.includes('chat')
        )
          return undefined;
        return {
          label: addTabLabel ?? 'New chat',
          onAddTab: onAddTabClick,
          addChat: {
            label: addTabLabel ?? 'New chat',
            onAddChat: onAddTabClick,
          },
        };
      }

      const directChat =
        (activeKind === 'chat' || emptyChatGroup) &&
        onAddTabClick !== undefined &&
        !addMenuExcludeKinds?.includes('chat');
      const label = directChat ? (addTabLabel ?? 'New chat') : 'New tab';
      return {
        label: emptyChatGroup ? 'New tab' : label,
        onAddTab: handleToggleAddTabMenu,
        ...(directChat
          ? {
              addChat: {
                label,
                onAddChat: onAddTabClick,
                openMenu: handleToggleAddTabMenu,
              },
            }
          : {}),
        ...(quickAdd !== undefined ? { quickAdd } : {}),
        menu: panelMenu,
      };
    },
    [
      addTabLabel,
      hideAddTab,
      fixedTopology,
      fixedTopologyChromeForGroup,
      onAddTabClick,
      onQuickAddPanel,
      onNewTabInGroup,
      addTabMenuGroupId,
      addTabMenuTrigger,
      addMenuExcludeKinds,
      handleAddTabSelect,
      handleCloseAddTabMenu,
      handleToggleAddTabMenu,
      renderAddTabMenu,
      worktreeKey,
    ],
  );

  const popOut = useMemo(
    () =>
      canPopOutPanel !== undefined && onPopOutPanel !== undefined
        ? {
            canPopOutGroup: ({ groupId }: PanelGroupModel): boolean =>
              usePanelLayoutStore
                .getState()
                .layouts[worktreeKey]?.groups[groupId]?.tabs.every((tab) =>
                  canPopOutPanel(tab.kind),
                ) === true,
            canPopOutPanel,
          }
        : undefined,
    [canPopOutPanel, onPopOutPanel, worktreeKey],
  );

  return (
    <>
      {viewModel === null || controller === null ? (
        loadingFallback
      ) : (
        <PanelHostContext.Provider value={hostState}>
          <PanelWorktreeContext.Provider value={ownerSelection}>
            <PanelGridHost
              layout={viewModel}
              gridController={controller}
              callbacks={callbacks}
              renderPanelContent={renderPanelContent}
              getPanelContentElement={getPanelContentElement}
              renderTabIcon={renderTabIcon}
              renderCollapsedTabIcon={renderCollapsedTabIcon}
              renderTabLabel={renderTabLabel}
              onTabIntent={onTabIntent}
              getTabTitle={getTabTitle}
              isTabTitlePrivate={isTabTitlePrivate}
              renderTabAccessibleStatus={renderTabAccessibleStatus}
              renderTabTooltip={renderTabTooltip}
              renderTabHoverCard={renderTabHoverCard}
              renderTabTrailing={renderTabTrailing}
              getTabAction={getTabAction}
              canCloseTab={canCloseTab}
              canDragTab={canDragTab}
              tabStyle={tabStyle}
              canPopOutGroup={
                fixedTopology ? undefined : popOut?.canPopOutGroup
              }
              fixedTopology={fixedTopology}
              fixedTopologyChromeForGroup={fixedTopologyChromeForGroup}
              onLayoutGrid={handleLayoutGrid}
              addTabForGroup={addTabForGroup}
              tabStripAccessoryForGroup={tabStripAccessoryForGroup}
              renderTabBarForGroup={renderTabBarForGroup}
              emptyContentForGroup={hostEmptyContentForGroup}
              onTabContextMenu={handleTabContextMenu}
              className="min-h-0 flex-1"
            />
          </PanelWorktreeContext.Provider>
        </PanelHostContext.Provider>
      )}
      {tabContextMenu !== null && (
        <PanelTabContextMenu
          layoutKey={worktreeKey}
          target={tabContextMenu}
          isTabHidden={isTabHidden}
          onClose={handleCloseTabContextMenu}
          onCloseTab={onCloseTab}
          onCloseTabs={onCloseTabs}
          canCloseTab={canCloseTab}
          {...(canBatchCloseTab ? { canBatchCloseTab } : {})}
          onCopyFilePath={onCopyFilePath}
          onCopyRelativeFilePath={onCopyRelativeFilePath}
          onOpenFileInFileManager={onOpenFileInFileManager}
          resolveFileTabPath={resolveFileTabPath}
          openInFileManagerLabel={openInFileManagerLabel}
          fileActionsFirst={fileActionsFirst}
          onShareSession={onShareSession}
          canShareSession={canShareSession}
          onExportSession={onExportSession}
          onRenameChat={onRenameChat}
          canRenameChat={canRenameChat}
          onRenameTerminal={onRenameTerminal}
          getArchiveAction={getTabArchiveAction}
          getLeadingActions={getTabLeadingActions}
          hideCloseItems={hideTabCloseItems}
          getChatReadState={getChatReadState}
          onSetChatUnread={onSetChatUnread}
          onNewWindow={popOut !== undefined ? handleNewWindow : undefined}
          canOpenInNewWindow={popOut?.canPopOutPanel}
          getStartPageMenuState={getStartPageMenuState}
          onToggleStartPage={onToggleStartPage}
          layoutLocked={fixedTopology}
          tabStyle={tabStyle}
        />
      )}
      <PanelContentRoot
        worktreeKey={worktreeKey}
        hostState={hostState}
        renderPanelContent={renderPanelContent}
        auxLayoutKeys={auxLayoutKeys}
        includeAuxWindows={includeAuxWindowContent}
        deferHiddenContent={deferHiddenPanelContent}
        isTabHidden={isTabHidden}
        errorHost={services.panelErrorHost}
      />
    </>
  );
}
