import { Surface } from '@canopy/ui-shared/components';
import { useChatTabRename } from '@/components/chat/ChatTabRenameDialog';
import { useTerminalRename } from '@canopy/ui-app/terminal-core';
import { acquirePanelContentElement } from '@/components/panels/PanelContentRoot';
import {
  PanelTabContextMenu,
  type PanelTabContextMenuTarget,
} from '@/components/panels/PanelTabContextMenu';
import {
  handleAuxPanelFindShortcut,
  handleAuxPanelNewTabShortcut,
} from '@/lib/auxPanelShortcuts';
import { brandText } from '@/lib/brand';
import { localPlatform } from '@/lib/local-platform';
import { usesNativeWindowFrame } from '@canopy/desktop-shared/platform-capabilities';
import { copyTextToClipboard } from '@/lib/clipboard';
import { formatFileReferencePath } from '@/lib/file-reference-paths';
import { useBusyChatCanCloseTab } from '@/lib/panels/busy-chat-panels';
import { useChatReadStateServices } from '@/lib/panels/chat-read-state';
import {
  closePanelGroup,
  closePanelTab,
  closePanelTabs,
} from '@/lib/panels/chat-panel-sync';
import { useCanBatchClosePanelTab } from '@/lib/panels/use-batch-close-panel-tab';
import {
  mirrorHtmlAttributesInto,
  mirrorStylesheetsInto,
} from '@/lib/panels/child-window-styles';
import { focusPanelGroupElement } from '@/lib/panels/panel-focus';
import {
  auxPanelHostState,
  PanelHostContext,
  type PanelHostState,
} from '@/lib/panels/panel-host-context';
import {
  PanelWorktreeContext,
  worktreeSelectionFromPanelOwnerKey,
} from '@/lib/panels/panel-worktree-context';
import { createAuxWindowBoundsWatcher } from '@/lib/panels/persistence-bridge';
import { renderPanelContent } from '@/lib/panels/registry';
import { splitGroupMovingActiveTab } from '@/lib/panels/split-active-tab';
import {
  renderPanelTabAccessibleStatus,
  renderPanelCollapsedTabIcon,
  renderPanelTabIcon,
  renderPanelTabLabel,
  renderPanelTabTrailing,
  usePanelTabTitleResolvers,
} from '@/lib/panels/tab-display';
import {
  requestRevealedTerminalPanelSpawn,
  requestSelectedTerminalPanelFocus,
} from '@/lib/panels/terminal-panel-activation';
import { useWorkspaceIsReadOnly } from '@/lib/workspace-access';
import { useScopeCapabilities } from '@/hooks/useScopeCapabilities';
import { useChatStore } from '@/stores/chatStore';
import { useNavigationMode } from '@/stores/navigationModeStore';
import { isLocalFileActionAvailable } from '@/lib/file-reveal';
import {
  getPanelLayoutViewModel,
  readPanelGroupRevealState,
  usePanelGridController,
  usePanelLayoutStore,
  usePanelLayoutViewModel,
} from '@/stores/panelLayoutStore';
import {
  getAuxWindowSourceLabel,
  usePanelWindowsStore,
  type PanelAuxWindowRecord,
} from '@/stores/panelWindowsStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { Tooltip } from '@canopy/ui-shared';
import { Button } from '@canopy/ui-shared/components';
import { PanelGridHost } from '@canopy/ui-shared/components/panels';
import { RevertIcon as AppCatalogRevertIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  DisposableStore,
  registerWindow,
  toDisposable,
  type PanelIntentCallbacks,
} from '@canopy/ui-shared/panels';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import { createPortal } from 'react-dom';

export interface AuxPanelWindowProps {
  record: PanelAuxWindowRecord;
  hostState: PanelHostState;
}

const CLOSE_POLL_INTERVAL_MS = 500;

const AUX_WINDOW_TRAFFIC_LIGHT_INSET_CSS = 'calc(78px / var(--ui-zoom, 1))';

function setAppRegion(
  element: HTMLElement | null,
  region: 'drag' | 'no-drag',
): void {
  element?.style.setProperty('-webkit-app-region', region);
}

export function AuxPanelWindow({
  record,
  hostState,
}: AuxPanelWindowProps): JSX.Element | null {
  const nativeWindowFrame = usesNativeWindowFrame(localPlatform());
  const {
    auxWindowId,
    worktreeKey,
    layoutKey,
    sourceGroupId,
    childWindow,
    focusOnOpen,
  } = record;

  const [container, setContainer] = useState<HTMLElement | null>(null);
  const tabStyle = 'fill';
  const fileActionsFirst = useNavigationMode() === 'work';
  const [tabContextMenu, setTabContextMenu] =
    useState<PanelTabContextMenuTarget | null>(null);
  const viewModel = usePanelLayoutViewModel(layoutKey);
  const controller = usePanelGridController(layoutKey);
  const didFocusContentRef = useRef(false);
  const ownerSelection = useMemo(
    () => worktreeSelectionFromPanelOwnerKey(worktreeKey),
    [worktreeKey],
  );
  const canCloseTab = useBusyChatCanCloseTab(
    ownerSelection?.projectId ?? null,
    ownerSelection?.worktreeId ?? null,
  );
  const openFileInFileManager = useCallback(
    (absolutePath: string): void => {
      if (!ownerSelection) return;
      void window.api.showInFinder({
        absolutePath,
        projectId: ownerSelection.projectId,
        worktreeId: ownerSelection.worktreeId,
      });
    },
    [ownerSelection],
  );
  const copyFilePath = useCallback((absolutePath: string): void => {
    void copyTextToClipboard(absolutePath);
  }, []);
  const copyRelativeFilePath = useCallback(
    (absolutePath: string): void => {
      if (!ownerSelection) return;
      void (async (): Promise<void> => {
        let worktreePath: string | undefined;
        try {
          worktreePath = await window.api.getWorktreePath(ownerSelection);
        } catch {
          worktreePath = undefined;
        }
        await copyTextToClipboard(
          formatFileReferencePath(absolutePath, worktreePath),
        );
      })();
    },
    [ownerSelection],
  );
  const resolveFileTabPath = useCallback(
    (fileTabId: string): string | undefined => {
      const worktreeChat = useChatStore.getState().worktreeChats[worktreeKey];
      const tab = worktreeChat?.tabs.find(
        (candidate) => candidate.id === fileTabId,
      );
      return tab?.kind === 'file' ? tab.filePath : undefined;
    },
    [worktreeKey],
  );

  const sourceLabel = useProjectsStore((s) =>
    getAuxWindowSourceLabel(worktreeKey, s.projects),
  );

  useEffect(() => {
    const notifyClosed = (): void => {
      usePanelWindowsStore.getState().handleChildWindowClosed(auxWindowId);
    };

    if (childWindow.closed) {
      notifyClosed();
      return undefined;
    }

    const childDocument = childWindow.document;
    const disposables = new DisposableStore();

    disposables.add(registerWindow(childWindow));

    const csp = childDocument.createElement('meta');
    csp.httpEquiv = 'Content-Security-Policy';
    csp.content = "script-src 'none'";
    childDocument.head.appendChild(csp);

    disposables.add(mirrorStylesheetsInto(childDocument));
    disposables.add(mirrorHtmlAttributesInto(childDocument));

    childDocument.title = `${brandText.appName} Panels`;

    const root = document.createElement('div');
    childDocument.body.setAttribute('data-app-selection', '');
    root.style.position = 'fixed';
    root.style.inset = '0';
    root.style.display = 'flex';
    root.style.flexDirection = 'column';
    childDocument.body.appendChild(root);
    setContainer(root);
    disposables.add(
      toDisposable(() => {
        setContainer(null);
        root.remove();
      }),
    );

    if (focusOnOpen) {
      try {
        childWindow.focus();
      } catch {}
    }

    const boundsWatcher = createAuxWindowBoundsWatcher(
      childWindow,
      worktreeKey,
    );
    const checkBounds = (): void => {
      boundsWatcher.check();
    };
    childWindow.addEventListener('resize', checkBounds);

    childWindow.addEventListener('pagehide', notifyClosed);
    const pollHandle = window.setInterval(() => {
      if (childWindow.closed) {
        notifyClosed();
        return;
      }
      boundsWatcher.check();
    }, CLOSE_POLL_INTERVAL_MS);

    return (): void => {
      window.clearInterval(pollHandle);
      try {
        childWindow.removeEventListener('pagehide', notifyClosed);
        childWindow.removeEventListener('resize', checkBounds);
      } catch {}
      disposables.dispose();
      if (!childWindow.closed) {
        childWindow.close();
      }
    };
  }, [auxWindowId, childWindow, focusOnOpen, worktreeKey]);

  useEffect(() => {
    if (ownerSelection === null || childWindow.closed) {
      return undefined;
    }

    const handleKeyDown = (event: KeyboardEvent): void => {
      handleAuxPanelNewTabShortcut({
        event,
        projectId: ownerSelection.projectId,
        worktreeId: ownerSelection.worktreeId,
        layoutKey,
        createChatTab: (): void => {
          useChatStore.getState().createTab(ownerSelection);
        },
      });
    };
    childWindow.addEventListener('keydown', handleKeyDown);
    return (): void => {
      try {
        childWindow.removeEventListener('keydown', handleKeyDown);
      } catch {}
    };
  }, [childWindow, layoutKey, ownerSelection]);

  useEffect(() => {
    if (childWindow.closed) {
      return undefined;
    }

    const handleKeyDown = (event: KeyboardEvent): void => {
      handleAuxPanelFindShortcut({
        event,
        childDocument: childWindow.document,
        readActiveGroupId: () =>
          getPanelLayoutViewModel(layoutKey)?.activeGroupId ?? null,
      });
    };
    childWindow.addEventListener('keydown', handleKeyDown);
    return (): void => {
      try {
        childWindow.removeEventListener('keydown', handleKeyDown);
      } catch {}
    };
  }, [childWindow, layoutKey]);

  useEffect(() => {
    if (
      !focusOnOpen ||
      didFocusContentRef.current ||
      container === null ||
      viewModel === null ||
      childWindow.closed
    ) {
      return;
    }
    didFocusContentRef.current = true;
    const activeGroupId = viewModel.activeGroupId;
    if (
      activeGroupId === null ||
      !focusPanelGroupElement(childWindow.document, activeGroupId)
    ) {
      try {
        const mergeBack = childWindow.document.querySelector(
          '[data-testid="panel-aux-window-merge-back"]',
        );
        if (mergeBack instanceof HTMLElement) {
          mergeBack.focus();
        }
      } catch {}
    }
  }, [focusOnOpen, container, viewModel, childWindow]);

  const canBatchClosePanelTab = useCanBatchClosePanelTab();
  const callbacks = useMemo<PanelIntentCallbacks>(() => {
    const store = usePanelLayoutStore.getState;
    const revealTerminal = (groupId: string, panelId?: string): void => {
      if (ownerSelection === null) return;
      requestRevealedTerminalPanelSpawn(
        ownerSelection.projectId,
        ownerSelection.worktreeId,
        layoutKey,
        groupId,
        panelId,
      );
    };
    return {
      onSelectTab: (groupId, panelId): void => {
        store().selectTab(layoutKey, groupId, panelId);
        requestSelectedTerminalPanelFocus(
          layoutKey,
          groupId,
          panelId,
          childWindow.document,
        );
        revealTerminal(groupId, panelId);
      },
      onCloseTab: (groupId, panelId): void => {
        closePanelTab(layoutKey, groupId, panelId);
      },
      onCloseTabs: (groupId, panelIds): void => {
        closePanelTabs(layoutKey, groupId, [...panelIds]);
      },
      canBatchCloseTab: canBatchClosePanelTab,
      onCloseGroup: (groupId): void => {
        closePanelGroup(layoutKey, groupId);
      },
      onSplitGroup: (groupId, direction): void => {
        splitGroupMovingActiveTab(layoutKey, groupId, direction);
      },
      onMaximizeGroup: (groupId, maximized): void => {
        const before = readPanelGroupRevealState(layoutKey, groupId);
        store().maximizeGroup(layoutKey, groupId, maximized);
        if (maximized && before.collapsed) {
          revealTerminal(groupId, before.activePanelId);
        }
      },
      onCollapseGroup: (groupId, collapsed, options): void => {
        if (collapsed) {
          store().collapseGroup(layoutKey, groupId);
          return;
        }
        const before = readPanelGroupRevealState(layoutKey, groupId);
        store().expandGroup(layoutKey, groupId);
        if (before.collapsed && options?.gesture !== 'move') {
          revealTerminal(groupId, before.activePanelId);
        }
      },
      onExpandGroupToTab: (groupId, panelId): void => {
        store().expandGroup(layoutKey, groupId, { activatePanelId: panelId });
        requestSelectedTerminalPanelFocus(
          layoutKey,
          groupId,
          panelId,
          childWindow.document,
        );
        revealTerminal(groupId, panelId);
      },
      onFocusGroup: (groupId): void => {
        store().focusGroup(layoutKey, groupId);
      },
      onMovePanel: (panelId, targetGroupId, edge, targetIndex): void => {
        store().movePanel(layoutKey, panelId, targetGroupId, edge, targetIndex);
      },
      onReorderTab: (groupId, panelId, toIndex): void => {
        store().reorderTab(layoutKey, groupId, panelId, toIndex);
      },
    };
  }, [canBatchClosePanelTab, childWindow, layoutKey, ownerSelection]);

  const getPanelContentElement = useCallback(
    (panelId: string): HTMLElement | null =>
      acquirePanelContentElement(worktreeKey, panelId),
    [worktreeKey],
  );

  const handleLayoutGrid = useCallback(
    (width: number, height: number): void => {
      usePanelLayoutStore.getState().layoutContainer(layoutKey, width, height);
    },
    [layoutKey],
  );

  const handleTabContextMenu = useCallback(
    (
      groupId: string,
      panelId: string,
      clientX: number,
      clientY: number,
      selectedPanelIds?: readonly string[],
    ): void => {
      setTabContextMenu({
        groupId,
        panelId,
        x: clientX,
        y: clientY,
        ...(selectedPanelIds ? { selectedPanelIds } : {}),
      });
    },
    [],
  );
  const handleCloseTabContextMenu = useCallback((): void => {
    setTabContextMenu(null);
  }, []);
  const readOnly = useWorkspaceIsReadOnly();
  const scopeCapabilities = useScopeCapabilities({
    projectId: ownerSelection?.projectId ?? '',
  });
  const chatReadState = useChatReadStateServices(ownerSelection);
  const chatTabRename = useChatTabRename();
  const openChatTabRename = chatTabRename.open;
  const handleRenameChat = useCallback(
    (chatTabId: string, ownerDocument?: Document): void => {
      if (!ownerSelection) return;
      openChatTabRename({
        projectId: ownerSelection.projectId,
        worktreeId: ownerSelection.worktreeId,
        tabId: chatTabId,
        ...(ownerDocument ? { ownerDocument } : {}),
      });
    },
    [openChatTabRename, ownerSelection],
  );
  const terminalRename = useTerminalRename(
    ownerSelection?.projectId ?? '',
    ownerSelection?.worktreeId ?? '',
  );
  const tabTitles = usePanelTabTitleResolvers();
  const terminalRenameAllowed = scopeCapabilities.terminalRename === true;

  if (container === null || viewModel === null || controller === null) {
    return null;
  }

  return createPortal(
    <PanelHostContext.Provider value={auxPanelHostState(hostState)}>
      <Surface
        data-testid="panel-aux-window-root"
        data-window="aux"
        data-aux-window-id={auxWindowId}
        data-source-group-id={sourceGroupId}
        role="application"
        aria-label={`${brandText.appName} panels`}
        variant="app-pane"
        extent="parent"
        className="flex min-h-0 flex-1 flex-col"
      >
        <Surface
          as="header"
          variant="tinted-panel"
          boundary="bottom"
          extent="aux-toolbar"
          padding="titlebar-trailing"
          direction="row"
          gap="inline"
          ref={(el): void => {
            setAppRegion(el, nativeWindowFrame ? 'no-drag' : 'drag');
          }}
          data-testid="panel-aux-window-top-bar"
          className="shrink-0 items-center"
          nativeLeadingInset={
            nativeWindowFrame ? 8 : AUX_WINDOW_TRAFFIC_LIGHT_INSET_CSS
          }
        >
          <div
            data-testid="panel-aux-window-source"
            className="min-w-0 flex-1 truncate text-xs fg-secondary"
            title={sourceLabel}
          >
            {sourceLabel}
          </div>
          <Tooltip label="Move back to main window">
            <Button
              size="compact"
              ref={(el): void => {
                setAppRegion(el, 'no-drag');
              }}
              data-testid="panel-aux-window-merge-back"
              aria-label="Move back to main window"
              onClick={(): void => {
                usePanelWindowsStore.getState().mergeBack(auxWindowId);
              }}
            >
              <AppCatalogRevertIcon size="sm" aria-hidden="true" />
              Move back
            </Button>
          </Tooltip>
        </Surface>
        <PanelWorktreeContext.Provider value={ownerSelection}>
          <PanelGridHost
            layout={viewModel}
            gridController={controller}
            callbacks={callbacks}
            renderPanelContent={renderPanelContent}
            getPanelContentElement={getPanelContentElement}
            renderTabIcon={renderPanelTabIcon}
            renderCollapsedTabIcon={renderPanelCollapsedTabIcon}
            renderTabLabel={renderPanelTabLabel}
            {...tabTitles}
            renderTabAccessibleStatus={renderPanelTabAccessibleStatus}
            renderTabTrailing={renderPanelTabTrailing}
            canCloseTab={canCloseTab}
            tabStyle={tabStyle}
            onLayoutGrid={handleLayoutGrid}
            onTabContextMenu={handleTabContextMenu}
            windowLabel="aux"
            className="min-h-0 flex-1"
          />
        </PanelWorktreeContext.Provider>
        {tabContextMenu !== null && (
          <PanelTabContextMenu
            layoutKey={layoutKey}
            target={tabContextMenu}
            onClose={handleCloseTabContextMenu}
            onCloseTab={closePanelTab}
            onCloseTabs={closePanelTabs}
            canCloseTab={canCloseTab}
            canBatchCloseTab={canBatchClosePanelTab}
            onCopyFilePath={copyFilePath}
            onCopyRelativeFilePath={copyRelativeFilePath}
            onOpenFileInFileManager={
              !readOnly &&
              ownerSelection &&
              scopeCapabilities.fileSystemAccess !== 'none' &&
              isLocalFileActionAvailable('showInFinder')
                ? openFileInFileManager
                : undefined
            }
            resolveFileTabPath={resolveFileTabPath}
            fileActionsFirst={fileActionsFirst}
            onRenameChat={
              ownerSelection &&
              !readOnly &&
              scopeCapabilities.chatTabCreation !== false &&
              scopeCapabilities.chatTabManagement !== false
                ? handleRenameChat
                : undefined
            }
            onRenameTerminal={
              ownerSelection && !readOnly && terminalRenameAllowed
                ? terminalRename.open
                : undefined
            }
            getChatReadState={chatReadState?.getChatReadState}
            onSetChatUnread={chatReadState?.onSetChatUnread}
            ownerDocument={childWindow.document}
            tabStyle={tabStyle}
          />
        )}
        {chatTabRename.dialog}
        {terminalRename.dialog}
      </Surface>
    </PanelHostContext.Provider>,
    container,
  );
}
