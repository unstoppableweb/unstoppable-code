import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import { useChatTabRename } from '@/components/chat/ChatTabRenameDialog';
import { useTerminalRename } from '@canopy/ui-app/terminal-core';
import { PanelAddTabMenu } from '@/components/panels/PanelAddTabMenu';
import { ExportSessionConfirmationModal } from '@/components/shared/ExportSessionConfirmationModal';
import { ShareRunModal } from '@/components/shared/ShareRunModal';
import {
  PanelCloseIcon,
  PanelGridLoadingCard,
  type PanelTabAction,
  type PanelTabBarProps,
} from '@canopy/ui-shared/components/panels';
import {
  ConfirmDialog,
  type TabContextMenuItem,
} from '@canopy/ui-shared/components';
import { BOT_CONVERSATIONS_COPY } from '@canopy/ui-app/bots';
import {
  closeAllBotConversationTabs,
  closeBotConversationTab,
} from '@/components/bots/useBotStripConversations';
import {
  archiveCloudTask,
  cloudTaskArchiveFailure,
} from '@/cloud-chats/archive-cloud-task';
import { POSTHOG_REPLAY_MASK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { useExportSessionAction } from '@/hooks/useExportSessionAction';
import { useShareRunAction } from '@/hooks/useShareRunAction';
import { dispatchBrowserViewBoundsInvalidated } from '@/lib/browserViewBounds';
import { useDesktopBotWorkEntry } from '@/components/bots/desktop-bot-work-context';
import {
  useDesktopBotWorkEnabled,
  useDesktopBotWorkOff,
} from '@/lib/bots/bot-work-enabled';
import { botWorkTabAction } from '@/components/bots/bot-work-tab-action';
import { ActivityCardRoot } from '@/components/activity/ActivityCardControl';
import { panelErrorBoundaryHost } from '@/lib/desktop-error-boundary-host';
import { copyTextToClipboard } from '@/lib/clipboard';
import { formatFileReferencePath } from '@/lib/file-reference-paths';
import { addChatPanelToGroup } from '@/lib/panels/addChatPanel';
import { pairedTaskHidesPanelKind } from '@/lib/panels/paired-computer-support';
import { usePairedComputerConnectionStore } from '@/stores/chat/paired-computer/connection-store';
import { chatTabHasArchivableHistory } from '@/stores/chat/close-guard';
import {
  activateBoundBrowserPanel,
  initBrowserPanelActivation,
  registerShownPanelLayout,
} from '@/lib/panels/browser-panel-activation';
import { initBrowserPanelSync } from '@/lib/panels/browser-panel-sync';
import { isBusyChatPanel, useBusyChatIds } from '@/lib/panels/busy-chat-panels';
import { initChatPanelReveal } from '@/lib/panels/chat-panel-activation';
import { useChatReadStateServices } from '@/lib/panels/chat-read-state';
import {
  closePanelGroup,
  closePanelTab,
  closePanelTabs,
  initChatPanelSync,
} from '@/lib/panels/chat-panel-sync';
import {
  isBotWorkTabHidden,
  leaveHiddenWork,
} from '@/lib/panels/bot-work-panel';
import { useCanBatchClosePanelTab } from '@/lib/panels/use-batch-close-panel-tab';
import { isLastTabOfFixedGroup } from '@/lib/panels/fixed-group-close';
import {
  createBrowserPanel,
  createTerminalPanel,
} from '@/lib/panels/panel-creation-actions';
import {
  DEFAULT_CHAT_GROUP_ID,
  DEFAULT_EXTRAS_GROUP_ID,
  DEFAULT_TERMINAL_GROUP_ID,
} from '@/lib/panels/panel-group-ids';
import type { PanelHostState } from '@/lib/panels/panel-host-context';
import {
  disposeWorktreePanelHydration,
  ensureWorktreePanelLayout,
  recordChatPanelPick,
} from '@/lib/panels/persistence-bridge';
import { initPipelinePanelSync } from '@/lib/panels/pipeline-panel-sync';
import { initPlanPanelSync } from '@/lib/panels/plan-panel-sync';
import { initModPanePanelSync } from '@/lib/panels/mod-pane-panel-sync';
import { getPanelDefinition, renderPanelContent } from '@/lib/panels/registry';
import {
  renderPanelTabAccessibleStatus,
  renderPanelCollapsedTabIcon,
  renderPanelTabIcon,
  renderPanelTabLabel,
  renderPanelTabTooltip,
  renderPanelTabTrailing,
  usePanelTabTitleResolvers,
} from '@/lib/panels/tab-display';
import {
  requestRevealedTerminalPanelSpawn,
  requestSelectedTerminalPanelFocus,
} from '@/lib/panels/terminal-panel-activation';
import { initTerminalPanelSync } from '@/lib/panels/terminal-panel-sync';
import { panelKindsUnavailableFor } from '@/lib/panels/scope-panel-kinds';
import { webCoreLocalId } from '@/lib/chat-authority';
import { useScopeCapabilities } from '@/hooks/useScopeCapabilities';
import { workspaceFileSourceFor } from '@/lib/files/workspace-file-source';
import { installPanelTestApi } from '@/lib/panels/test-api';
import { pt } from '@/lib/platform-text';
import { isInAppBrowserAvailable } from '@/lib/remote-control/in-app-browser-availability';
import { canTransferChatSession } from '@/lib/session-transfer-eligibility';
import {
  startPageFromAbsolutePath,
  startPageFromBrowserUrl,
  startPagesEqual,
} from '@/lib/start-page/project-start-page';
import { saveStartPageFromAction } from '@/lib/start-page/save-start-page';
import { uiText } from '@/lib/ui-text';
import { selectBrowserSnapshot, useBrowserStore } from '@/stores/browserStore';
import {
  endChatIntent,
  noteChatIntent,
  type ChatPrefetchTarget,
} from '@/stores/chat/chat-prefetch';
import { useChatStore } from '@/stores/chatStore';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import {
  BOT_PRIMARY_SCOPE_ID,
  botIdForProjectId,
} from '@canopy/protocol/chat-targets';
import { useNavigationMode } from '@/stores/navigationModeStore';
import { isLocalFileActionAvailable } from '@/lib/file-reveal';
import { createChatTabHoverCardRenderer } from '@/lib/panels/chat-tab-preview';
import { renderBrowserTabHoverCard } from '@/lib/panels/browser-tab-preview';
import {
  makeWorktreePanelKey,
  setFixedSidePanelTabsClosable,
  usePanelLayoutStore,
} from '@/stores/panelLayoutStore';
import { usePanelWindowsStore } from '@/stores/panelWindowsStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { useStartPageStore } from '@/stores/startPageStore';
import {
  useShownWorkspaceLayoutMode,
  useWorkspaceLayoutModeStore,
} from '@/stores/workspaceLayoutModeStore';
import type { FileTreeRoot } from '@canopy/desktop-shared/types';
import { CHAT_UNIT_LABEL, isPanelKind, type PanelKind } from '@canopy/protocol';
import type { ProjectStartPage } from '@canopy/protocol/start-page';
import {
  PanelGridSurface as SharedPanelGridSurface,
  type PanelAddTabMenuRenderProps,
  type PanelGridSurfaceServices,
} from '@canopy/ui-app/panel-grid-surface';
import { LayoutDashboardIcon } from '@canopy/ui-shared/icons/AppIcons';
import type { PanelGroupModel, PanelTabModel } from '@canopy/ui-shared/panels';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { useShallow } from 'zustand/react/shallow';
import { SidePanelEmptyState } from './SidePanelEmptyState';

export interface PanelGridSurfaceProps {
  projectId: string;
  worktreeId: string;
  hostState: PanelHostState;
  includeAuxWindowContent?: boolean;
  addMenuExcludeKinds?: readonly PanelKind[];
  onNewChatTab?: (groupId: string) => void;
  renderChatGroupTabBar?: (props: PanelTabBarProps) => ReactNode;
  loadingLabel?: string;
}

const seededSidePanelNewTabIds = new Set<string>();

const EMPTY_START_PAGE_ROOTS: FileTreeRoot[] = [];
const REMEMBERED_START_PAGE_ROOTS_LIMIT = 64;
const startPageRootsByWorktree = new Map<string, FileTreeRoot[]>();

function rememberedStartPageRoots(worktreeKey: string): FileTreeRoot[] {
  return startPageRootsByWorktree.get(worktreeKey) ?? EMPTY_START_PAGE_ROOTS;
}

function rememberStartPageRoots(
  worktreeKey: string,
  roots: FileTreeRoot[],
): void {
  startPageRootsByWorktree.delete(worktreeKey);
  startPageRootsByWorktree.set(worktreeKey, roots);
  if (startPageRootsByWorktree.size > REMEMBERED_START_PAGE_ROOTS_LIMIT) {
    for (const oldest of startPageRootsByWorktree.keys()) {
      startPageRootsByWorktree.delete(oldest);
      break;
    }
  }
}

function canDesktopPanelPopOut(kind: string): boolean {
  return isPanelKind(kind) && getPanelDefinition(kind).canPopOut;
}

function canBotPagePanelPopOut(kind: string): boolean {
  return kind !== 'chat' && canDesktopPanelPopOut(kind);
}

function popOutGroupService(layoutKey: string, groupId: string): void {
  usePanelWindowsStore.getState().popOutGroup(layoutKey, groupId);
}

function popOutPanelService(
  layoutKey: string,
  groupId: string,
  panelId: string,
): void {
  usePanelWindowsStore.getState().popOutPanel(layoutKey, groupId, panelId);
}

function initializeSurface(worktreeKey: string): (() => void) | undefined {
  initChatPanelSync();
  initBrowserPanelActivation();
  initBrowserPanelSync();
  initPipelinePanelSync();
  initPlanPanelSync();
  initModPanePanelSync();
  initTerminalPanelSync();
  initChatPanelReveal();
  const disposePanelTestApi = installPanelTestApi(worktreeKey);
  return (): void => {
    disposePanelTestApi?.();
  };
}

function renderAddTabMenu(props: PanelAddTabMenuRenderProps): ReactNode {
  return <PanelAddTabMenu {...props} />;
}

function minimalChromeForGroup(
  group: PanelGroupModel,
): { hideLabel: string } | undefined {
  if (group.groupId === DEFAULT_EXTRAS_GROUP_ID) {
    return { hideLabel: 'Close side panel' };
  }
  if (group.groupId === DEFAULT_TERMINAL_GROUP_ID) {
    return { hideLabel: 'Close bottom drawer' };
  }
  return undefined;
}

function createTabHoverCardRenderer(
  projectId: string,
  worktreeId: string,
): (tab: PanelTabModel) => ReactNode | null {
  const renderChat = createChatTabHoverCardRenderer(projectId, worktreeId);
  return (tab): ReactNode | null =>
    renderBrowserTabHoverCard(tab) ?? renderChat(tab);
}

export function PanelGridSurface({
  projectId,
  worktreeId,
  hostState,
  includeAuxWindowContent = true,
  addMenuExcludeKinds,
  onNewChatTab,
  renderChatGroupTabBar,
  loadingLabel,
}: PanelGridSurfaceProps): JSX.Element {
  const worktreeKey = makeWorktreePanelKey(projectId, worktreeId);
  const hostVisible = hostState.visible !== false;
  useEffect(
    () => (hostVisible ? registerShownPanelLayout(worktreeKey) : undefined),
    [hostVisible, worktreeKey],
  );
  const fileActionsFirst = useNavigationMode() === 'work';
  const canRevealFile = isLocalFileActionAvailable('showInFinder');
  const projectType = useProjectsStore(
    (state) => state.projects.find((project) => project.id === projectId)?.type,
  );
  const resolvedStartPage = useStartPageStore(
    (state) => state.resolved[`${projectId}:${worktreeId}`],
  );
  const [startPageRootsState, setStartPageRootsState] = useState(() => ({
    worktreeKey,
    roots: rememberedStartPageRoots(worktreeKey),
  }));
  const startPageRoots =
    startPageRootsState.worktreeKey === worktreeKey
      ? startPageRootsState.roots
      : rememberedStartPageRoots(worktreeKey);
  const scopeCapabilities = useScopeCapabilities({ projectId });
  const scopeHasLocalFiles =
    scopeCapabilities.fileSystemAccess !== 'none' &&
    workspaceFileSourceFor(worktreeId).onThisComputer;
  const botsExperimentOn = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const isBotProject = botIdForProjectId(projectId) !== null;
  const canCreateChatTab =
    scopeCapabilities.chatTabCreation !== false &&
    (botsExperimentOn || !isBotProject || worktreeId !== BOT_PRIMARY_SCOPE_ID);
  const canManageChatTabs =
    canCreateChatTab && scopeCapabilities.chatTabManagement !== false;
  const rootChatTabKept = scopeCapabilities.chatRootTabLifecycle !== true;
  const rootChatId = webCoreLocalId(worktreeId);
  const withRootChatTabKept = useCallback(
    (
      canClose: ((tab: PanelTabModel) => boolean) | undefined,
    ): ((tab: PanelTabModel) => boolean) | undefined =>
      rootChatTabKept && rootChatId !== null
        ? (tab): boolean =>
            !(
              tab.kind === 'chat' &&
              (tab.instance?.chatTabId === worktreeId ||
                tab.instance?.chatTabId === rootChatId)
            ) &&
            (canClose?.(tab) ?? true)
        : canClose,
    [rootChatId, rootChatTabKept, worktreeId],
  );
  const keepsBotPrimaryTab = botsExperimentOn && isBotProject;
  const isBotPrimaryChatTab = useCallback(
    (chatTabId: string | undefined): boolean =>
      keepsBotPrimaryTab &&
      chatTabId !== undefined &&
      useChatStore
        .getState()
        .worktreeChats[`${projectId}/${worktreeId}`]?.tabs.find(
          (chatTab) => chatTab.id === chatTabId,
        )?.role === 'primary',
    [keepsBotPrimaryTab, projectId, worktreeId],
  );
  const isBotPrimaryChatPanel = useCallback(
    (tab: PanelTabModel): boolean =>
      tab.kind === 'chat' && isBotPrimaryChatTab(tab.instance?.chatTabId),
    [isBotPrimaryChatTab],
  );
  const isRenamableChatTab = useCallback(
    (chatTabId: string): boolean => !isBotPrimaryChatTab(chatTabId),
    [isBotPrimaryChatTab],
  );
  const withBotPrimaryTabKept = useCallback(
    (
      canClose: ((tab: PanelTabModel) => boolean) | undefined,
    ): ((tab: PanelTabModel) => boolean) | undefined =>
      keepsBotPrimaryTab
        ? (tab): boolean =>
            !isBotPrimaryChatPanel(tab) && (canClose?.(tab) ?? true)
        : canClose,
    [isBotPrimaryChatPanel, keepsBotPrimaryTab],
  );
  const [archiveTaskTitle, setArchiveTaskTitle] = useState<string | null>(null);
  const [archiveTaskStatus, setArchiveTaskStatus] = useState<
    'idle' | 'busy' | 'failed'
  >('idle');
  const [archiveTaskFailure, setArchiveTaskFailure] = useState('');
  const rootChatArchiveAction = useMemo(
    () =>
      rootChatTabKept && rootChatId !== null
        ? (
            tab: PanelTabModel,
          ): { label: string; onSelect: () => void } | undefined =>
            tab.kind === 'chat' &&
            (tab.instance?.chatTabId === worktreeId ||
              tab.instance?.chatTabId === rootChatId)
              ? {
                  label: 'Archive task',
                  onSelect: (): void => setArchiveTaskTitle(tab.title ?? ''),
                }
              : undefined
        : undefined,
    [rootChatId, rootChatTabKept, worktreeId],
  );
  useEffect(() => {
    if (!scopeHasLocalFiles) return;
    let canceled = false;
    void Promise.all([
      window.api.getFileTreeRoots({ projectId, worktreeId }),
      useStartPageStore.getState().refresh(projectId, worktreeId),
    ])
      .then(([response]) => {
        const known = rememberedStartPageRoots(worktreeKey);
        const roots =
          JSON.stringify(known) === JSON.stringify(response.roots)
            ? known
            : response.roots;
        rememberStartPageRoots(worktreeKey, roots);
        if (canceled) return;
        setStartPageRootsState((current) =>
          current.worktreeKey === worktreeKey && current.roots === roots
            ? current
            : { worktreeKey, roots },
        );
      })
      .catch(() => undefined);
    return (): void => {
      canceled = true;
    };
  }, [projectId, scopeHasLocalFiles, worktreeId, worktreeKey]);

  const startPageForTab = useCallback(
    (tab: PanelTabModel): ProjectStartPage | null => {
      if (!projectType) return null;
      if (tab.kind === 'file-diff') {
        const filePath =
          tab.instance?.filePath ??
          (tab.instance?.fileTabId
            ? useChatStore
                .getState()
                .worktreeChats[worktreeKey]?.tabs.find(
                  (chatTab) => chatTab.id === tab.instance?.fileTabId,
                )?.filePath
            : undefined);
        return filePath
          ? startPageFromAbsolutePath(filePath, startPageRoots, projectType)
          : null;
      }
      if (tab.kind !== 'browser' || !tab.instance?.browserId) return null;
      const snapshot = selectBrowserSnapshot(
        useBrowserStore.getState(),
        projectId,
        worktreeId,
        tab.instance.browserId,
      );
      if (!snapshot) return null;
      return startPageFromBrowserUrl(snapshot.url, startPageRoots, projectType);
    },
    [projectId, projectType, startPageRoots, worktreeId, worktreeKey],
  );
  const unavailableForScope = useMemo(
    () => panelKindsUnavailableFor(scopeCapabilities, projectId),
    [scopeCapabilities, projectId],
  );
  const pairedTerminalHidden = usePairedComputerConnectionStore(() =>
    pairedTaskHidesPanelKind(worktreeKey, 'terminal'),
  );
  const layoutMode = useShownWorkspaceLayoutMode(worktreeKey);
  const modeHydrated = layoutMode !== null;
  const minimal = layoutMode === 'minimal';
  const effectiveAddMenuExcludeKinds = useMemo(():
    | readonly PanelKind[]
    | undefined => {
    const kinds = addMenuExcludeKinds;
    const unavailable: PanelKind[] = [...unavailableForScope];
    if (!canCreateChatTab) unavailable.push('chat');
    if (!isInAppBrowserAvailable()) unavailable.push('browser');
    if (pairedTerminalHidden) unavailable.push('terminal');
    unavailable.push('activity-section');
    return unavailable.length > 0 ? [...(kinds ?? []), ...unavailable] : kinds;
  }, [
    addMenuExcludeKinds,
    canCreateChatTab,
    pairedTerminalHidden,
    unavailableForScope,
  ]);
  const layoutInMemory = usePanelLayoutStore(
    (state) => state.layouts[worktreeKey] !== undefined,
  );
  const gridLoading = !modeHydrated || !layoutInMemory;

  useEffect(() => {
    setFixedSidePanelTabsClosable(true);
  }, []);
  const sidePanelEmpty = usePanelLayoutStore(
    (state) =>
      state.layouts[worktreeKey]?.groups[DEFAULT_EXTRAS_GROUP_ID]?.tabs
        .length === 0,
  );
  useEffect(() => {
    if (!sidePanelEmpty) return;
    const store = usePanelLayoutStore.getState();
    const maximizedGroupId = store.layouts[worktreeKey]?.maximizedGroupId;
    if (maximizedGroupId) {
      store.maximizeGroup(worktreeKey, maximizedGroupId, false);
    }
    if (
      usePanelLayoutStore.getState().layouts[worktreeKey]?.groups[
        DEFAULT_EXTRAS_GROUP_ID
      ]?.collapsed === undefined
    ) {
      store.collapseGroup(worktreeKey, DEFAULT_EXTRAS_GROUP_ID);
    }
    const panelId = usePanelLayoutStore
      .getState()
      .addTab(worktreeKey, DEFAULT_EXTRAS_GROUP_ID, 'new-tab', {
        instance: { newTabId: crypto.randomUUID() },
        title: 'New tab',
        activate: false,
      });
    if (panelId !== null) seededSidePanelNewTabIds.add(panelId);
  }, [sidePanelEmpty, worktreeKey]);
  const seededNewTabsToClose = usePanelLayoutStore(
    useShallow((state): string[] => {
      const group = state.layouts[worktreeKey]?.groups[DEFAULT_EXTRAS_GROUP_ID];
      if (
        !group ||
        !group.activePanelId ||
        seededSidePanelNewTabIds.has(group.activePanelId)
      )
        return [];
      return group.tabs.flatMap((tab) =>
        tab.kind === 'new-tab' && seededSidePanelNewTabIds.has(tab.panelId)
          ? [tab.panelId]
          : [],
      );
    }),
  );
  useEffect(() => {
    const store = usePanelLayoutStore.getState();
    for (const panelId of seededNewTabsToClose) {
      seededSidePanelNewTabIds.delete(panelId);
      store.closeTab(worktreeKey, DEFAULT_EXTRAS_GROUP_ID, panelId);
    }
  }, [seededNewTabsToClose, worktreeKey]);
  useLayoutEffect(() => {
    void useWorkspaceLayoutModeStore.getState().load(worktreeKey);
  }, [worktreeKey]);
  useEffect(
    () => (): void => disposeWorktreePanelHydration(worktreeKey),
    [worktreeKey],
  );
  const busyChatIds = useBusyChatIds(projectId, worktreeId);
  const share = useShareRunAction(projectId, worktreeId);
  const exportSession = useExportSessionAction(projectId, worktreeId);
  const openShare = share.open;
  const openExport = exportSession.open;
  const auxWindows = usePanelWindowsStore((state) => state.auxWindows);
  const auxLayoutKeys = useMemo(
    (): string[] => Object.values(auxWindows).map((record) => record.layoutKey),
    [auxWindows],
  );
  const openFileInFileManager = useCallback(
    (absolutePath: string): void => {
      void window.api.showInFinder({
        absolutePath,
        projectId,
        worktreeId,
      });
    },
    [projectId, worktreeId],
  );
  const copyFilePath = useCallback((absolutePath: string): void => {
    void copyTextToClipboard(absolutePath);
  }, []);
  const copyRelativeFilePath = useCallback(
    (absolutePath: string): void => {
      void (async (): Promise<void> => {
        let worktreePath: string | undefined;
        try {
          worktreePath = await window.api.getWorktreePath({
            projectId,
            worktreeId,
          });
        } catch {
          worktreePath = undefined;
        }
        await copyTextToClipboard(
          formatFileReferencePath(absolutePath, worktreePath),
        );
      })();
    },
    [projectId, worktreeId],
  );
  const resolveFileTabPath = useCallback(
    (fileTabId: string): string | undefined => {
      const worktreeChat =
        useChatStore.getState().worktreeChats[`${projectId}/${worktreeId}`];
      const tab = worktreeChat?.tabs.find(
        (candidate) => candidate.id === fileTabId,
      );
      return tab?.kind === 'file' ? tab.filePath : undefined;
    },
    [projectId, worktreeId],
  );

  const handleShareSession = useCallback(
    (chatTabId: string, ownerDocument?: Document): void => {
      const chat =
        useChatStore.getState().worktreeChats[`${projectId}/${worktreeId}`];
      const tab = chat?.tabs.find((candidate) => candidate.id === chatTabId);
      openShare(
        chatTabId,
        tab?.title ?? 'Session',
        ownerDocument,
        tab?.sharedRun,
      );
    },
    [openShare, projectId, worktreeId],
  );

  const shareEntryVisible = share.entryVisible;
  const canShareSession = useCallback(
    (chatTabId: string): boolean => {
      const tab = useChatStore
        .getState()
        .worktreeChats[`${projectId}/${worktreeId}`]?.tabs.find(
          (candidate) => candidate.id === chatTabId,
        );
      return shareEntryVisible(tab?.sharedRun);
    },
    [projectId, shareEntryVisible, worktreeId],
  );

  const handleExportSession = useCallback(
    (chatTabId: string, ownerDocument?: Document): void => {
      openExport(chatTabId, ownerDocument);
    },
    [openExport],
  );

  const chatTabRename = useChatTabRename();
  const terminalRename = useTerminalRename(projectId, worktreeId);
  const tabTitles = usePanelTabTitleResolvers();
  const openTerminalRename = terminalRename.open;
  const openChatTabRename = chatTabRename.open;
  const handleRenameChat = useCallback(
    (chatTabId: string, ownerDocument?: Document): void => {
      if (!isRenamableChatTab(chatTabId)) return;
      openChatTabRename({
        projectId,
        worktreeId,
        tabId: chatTabId,
        ...(ownerDocument ? { ownerDocument } : {}),
      });
    },
    [isRenamableChatTab, openChatTabRename, projectId, worktreeId],
  );

  const chatReadState = useChatReadStateServices({ projectId, worktreeId });

  const renderTabBarForGroup = useMemo(
    () =>
      renderChatGroupTabBar === undefined
        ? undefined
        : (
            group: PanelGroupModel,
          ): ((props: PanelTabBarProps) => ReactNode) | undefined =>
            group.groupId === DEFAULT_CHAT_GROUP_ID
              ? renderChatGroupTabBar
              : undefined,
    [renderChatGroupTabBar],
  );

  const renderChatAddTabMenu = useMemo(
    () =>
      renderChatGroupTabBar === undefined || onNewChatTab === undefined
        ? renderAddTabMenu
        : (props: PanelAddTabMenuRenderProps): ReactNode => (
            <PanelAddTabMenu {...props} onNewChat={onNewChatTab} />
          ),
    [renderChatGroupTabBar, onNewChatTab],
  );

  const handleAddChatTab = useCallback(
    (groupId: string): void => {
      if (onNewChatTab !== undefined) {
        onNewChatTab(groupId);
        return;
      }
      addChatPanelToGroup(makeWorktreePanelKey(projectId, worktreeId), groupId);
    },
    [onNewChatTab, projectId, worktreeId],
  );

  const canCloseMinimalTab = useCallback(
    (tab: PanelTabModel): boolean =>
      !isLastTabOfFixedGroup(
        usePanelLayoutStore.getState().layouts[worktreeKey]?.groups,
        tab.panelId,
      ),
    [worktreeKey],
  );

  const canCloseTab = useMemo(
    () =>
      withBotPrimaryTabKept(
        withRootChatTabKept(
          !canManageChatTabs
            ? (tab: PanelTabModel): boolean =>
                tab.kind !== 'chat' && (!minimal || canCloseMinimalTab(tab))
            : minimal
              ? (tab: PanelTabModel): boolean =>
                  canCloseMinimalTab(tab) && !isBusyChatPanel(tab, busyChatIds)
              : busyChatIds.size > 0
                ? (tab: PanelTabModel): boolean =>
                    !isBusyChatPanel(tab, busyChatIds)
                : undefined,
        ),
      ),
    [
      busyChatIds,
      canCloseMinimalTab,
      canManageChatTabs,
      minimal,
      withBotPrimaryTabKept,
      withRootChatTabKept,
    ],
  );
  const handleCloseGroup = useCallback(
    (layoutKey: string, groupId: string): void => {
      const saved =
        usePanelLayoutStore.getState().layouts[layoutKey]?.groups[groupId]
          ?.tabs ?? [];
      const shown = saved.filter((tab) => !isBotWorkTabHidden(tab));
      if (
        renderChatGroupTabBar === undefined ||
        groupId !== DEFAULT_CHAT_GROUP_ID
      ) {
        if (shown.length === saved.length) {
          closePanelGroup(layoutKey, groupId);
          return;
        }
        closePanelTabs(
          layoutKey,
          groupId,
          shown.map((tab) => tab.panelId),
        );
        return;
      }
      const others = shown
        .filter((tab) => tab.kind !== 'chat')
        .map((tab) => tab.panelId);
      if (others.length > 0) closePanelTabs(layoutKey, groupId, others);
      void closeAllBotConversationTabs(projectId);
    },
    [projectId, renderChatGroupTabBar],
  );
  const chatGroupPanelIdsJoined = usePanelLayoutStore((state) =>
    renderChatGroupTabBar === undefined
      ? ''
      : (state.layouts[worktreeKey]?.viewModel.groups
          .find((group) => group.groupId === DEFAULT_CHAT_GROUP_ID)
          ?.tabs.filter((tab) => tab.kind === 'chat')
          .map((tab) => tab.panelId)
          .join('\u0001') ?? ''),
  );
  const isStripChatTab = useMemo(() => {
    const ids = new Set(
      chatGroupPanelIdsJoined === ''
        ? []
        : chatGroupPanelIdsJoined.split('\u0001'),
    );
    return (tab: PanelTabModel): boolean =>
      tab.kind === 'chat' && ids.has(tab.panelId);
  }, [chatGroupPanelIdsJoined]);
  const layoutCanCloseTab = useMemo(
    () =>
      renderChatGroupTabBar === undefined
        ? canCloseTab
        : (tab: PanelTabModel): boolean =>
            !isStripChatTab(tab) && (canCloseTab?.(tab) ?? true),
    [canCloseTab, isStripChatTab, renderChatGroupTabBar],
  );
  const hideChatTabCloseItems = useMemo(
    () => (renderChatGroupTabBar === undefined ? undefined : isStripChatTab),
    [isStripChatTab, renderChatGroupTabBar],
  );
  const chatTabLeadingActions = useMemo(
    () =>
      renderChatGroupTabBar === undefined
        ? undefined
        : (tab: PanelTabModel): readonly TabContextMenuItem[] => {
            const chatTabId =
              tab.kind === 'chat' ? tab.instance?.chatTabId : undefined;
            if (
              chatTabId === undefined ||
              !isStripChatTab(tab) ||
              isBotPrimaryChatPanel(tab) ||
              busyChatIds.has(chatTabId)
            )
              return [];
            return [
              {
                key: 'bot-close-tab',
                label: BOT_CONVERSATIONS_COPY.closeTab,
                icon: <PanelCloseIcon />,
                testId: 'panel-tab-context-close-tab',
                onSelect: (): void => {
                  void closeBotConversationTab(projectId, chatTabId);
                },
              },
            ];
          },
    [
      busyChatIds,
      isBotPrimaryChatPanel,
      isStripChatTab,
      projectId,
      renderChatGroupTabBar,
    ],
  );
  const tabArchiveAction = useMemo(() => {
    if (
      !keepsBotPrimaryTab ||
      worktreeId !== BOT_PRIMARY_SCOPE_ID ||
      !canManageChatTabs
    )
      return rootChatArchiveAction;
    return (
      tab: PanelTabModel,
    ): { label: string; onSelect: () => void } | undefined => {
      const rootAction = rootChatArchiveAction?.(tab);
      if (rootAction !== undefined) return rootAction;
      const chatTabId =
        tab.kind === 'chat' ? tab.instance?.chatTabId : undefined;
      if (chatTabId === undefined || canCloseTab?.(tab) === false)
        return undefined;
      const chatTab = useChatStore
        .getState()
        .worktreeChats[`${projectId}/${worktreeId}`]?.tabs.find(
          (candidate) => candidate.id === chatTabId,
        );
      if (chatTab === undefined || !chatTabHasArchivableHistory(chatTab))
        return undefined;
      return {
        label: 'Archive',
        onSelect: (): void => {
          const groups =
            usePanelLayoutStore.getState().layouts[worktreeKey]?.groups ?? {};
          const groupId = Object.keys(groups).find((id) =>
            groups[id]?.tabs.some(
              (candidate) => candidate.panelId === tab.panelId,
            ),
          );
          if (groupId !== undefined)
            closePanelTab(worktreeKey, groupId, tab.panelId);
        },
      };
    };
  }, [
    canCloseTab,
    canManageChatTabs,
    keepsBotPrimaryTab,
    projectId,
    rootChatArchiveAction,
    worktreeId,
    worktreeKey,
  ]);

  const canBatchClosePanelTab = useCanBatchClosePanelTab();
  const botWork = useDesktopBotWorkEntry();
  const showsBotWork = useDesktopBotWorkEnabled();
  const botWorkOff = useDesktopBotWorkOff();
  const maximizedGroupId = usePanelLayoutStore(
    (state) => state.layouts[worktreeKey]?.maximizedGroupId ?? null,
  );
  const hasLayout = usePanelLayoutStore(
    (state) => state.layouts[worktreeKey] !== undefined,
  );
  useEffect(() => {
    if (botWorkOff && hasLayout) leaveHiddenWork(worktreeKey);
  }, [botWorkOff, hasLayout, maximizedGroupId, worktreeKey]);
  const services = useMemo<PanelGridSurfaceServices>(
    () => ({
      renderPanelContent,
      panelErrorHost: panelErrorBoundaryHost,
      renderTabIcon: renderPanelTabIcon,
      renderCollapsedTabIcon: renderPanelCollapsedTabIcon,
      renderTabLabel: renderPanelTabLabel,
      onTabIntent: (groupId, tab, phase, source): void => {
        const chatId =
          tab.kind === 'chat' ? tab.instance?.chatTabId : undefined;
        const group =
          usePanelLayoutStore.getState().layouts[worktreeKey]?.groups[groupId];
        if (!chatId || !group || group.activePanelId === tab.panelId) return;
        const target: ChatPrefetchTarget = {
          kind: 'chat',
          projectId,
          worktreeId,
          chatId,
        };
        if (phase === 'start') noteChatIntent(target, source);
        else endChatIntent(target);
      },
      ...tabTitles,
      renderTabAccessibleStatus: renderPanelTabAccessibleStatus,
      renderTabTooltip: renderPanelTabTooltip,
      renderTabHoverCard: createTabHoverCardRenderer(projectId, worktreeId),
      renderTabTrailing: (tab): ReactNode => {
        const trailing = renderPanelTabTrailing(tab);
        const candidate = startPageForTab(tab);
        const isStartPage =
          candidate !== null &&
          startPagesEqual(candidate, resolvedStartPage?.startPage);

        return (
          <>
            {trailing}
            {isStartPage && (
              <span
                aria-label="Start page"
                title="Start page"
                className="inline-flex fg-secondary"
                data-testid="panel-tab-start-page"
              >
                <LayoutDashboardIcon size="sm" />
              </span>
            )}
          </>
        );
      },
      ...(botWork === null
        ? {}
        : {
            getTabAction: (tab: PanelTabModel): PanelTabAction | null =>
              isBotPrimaryChatPanel(tab) ? botWorkTabAction(botWork) : null,
          }),
      ...(showsBotWork
        ? {}
        : {
            isTabHidden: isBotWorkTabHidden,
          }),
      getStartPageMenuState: (tab): { isStartPage: boolean } | null => {
        const candidate = startPageForTab(tab);
        return candidate
          ? {
              isStartPage: startPagesEqual(
                candidate,
                resolvedStartPage?.startPage,
              ),
            }
          : null;
      },
      onToggleStartPage: (tab): void => {
        const candidate = startPageForTab(tab);
        if (!candidate) return;
        void saveStartPageFromAction(
          projectId,
          startPagesEqual(candidate, resolvedStartPage?.startPage)
            ? null
            : candidate,
          worktreeId,
        );
      },
      canDragTab: keepsBotPrimaryTab
        ? (tab: PanelTabModel): boolean => !isBotPrimaryChatPanel(tab)
        : undefined,
      canCloseTab: layoutCanCloseTab,
      canPopOutPanel: minimal
        ? undefined
        : renderChatGroupTabBar === undefined
          ? canDesktopPanelPopOut
          : canBotPagePanelPopOut,
      ensureLayout: ensureWorktreePanelLayout,
      onSurfaceInit: initializeSurface,
      activateBoundBrowserPanel,
      onSelectPanel: (layoutKey, groupId, panelId): void => {
        recordChatPanelPick(layoutKey, groupId, panelId);
        requestSelectedTerminalPanelFocus(
          layoutKey,
          groupId,
          panelId,
          document,
        );
        requestRevealedTerminalPanelSpawn(
          projectId,
          worktreeId,
          layoutKey,
          groupId,
          panelId,
        );
      },
      onExpandGroup: (layoutKey, groupId, panelId): void => {
        requestRevealedTerminalPanelSpawn(
          projectId,
          worktreeId,
          layoutKey,
          groupId,
          panelId,
        );
      },
      onBrowserViewBoundsInvalidated: dispatchBrowserViewBoundsInvalidated,
      onPopOutGroup: popOutGroupService,
      onPopOutPanel: popOutPanelService,
      onCloseTab: closePanelTab,
      onCloseGroup: handleCloseGroup,
      onCloseTabs: closePanelTabs,
      canBatchCloseTab: canBatchClosePanelTab,
      onCopyFilePath: copyFilePath,
      onCopyRelativeFilePath: copyRelativeFilePath,
      onOpenFileInFileManager: canRevealFile
        ? openFileInFileManager
        : undefined,
      resolveFileTabPath,
      openInFileManagerLabel: pt(uiText.fileManager.openItem),
      fileActionsFirst,
      onShareSession:
        scopeCapabilities.chatSessionTransfer === true &&
        canTransferChatSession(projectId)
          ? handleShareSession
          : undefined,
      canShareSession,
      onExportSession:
        scopeCapabilities.chatSessionTransfer === true &&
        canTransferChatSession(projectId)
          ? handleExportSession
          : undefined,
      onRenameChat: canManageChatTabs ? handleRenameChat : undefined,
      canRenameChat: keepsBotPrimaryTab ? isRenamableChatTab : undefined,
      onRenameTerminal:
        scopeCapabilities.terminalRename === true
          ? openTerminalRename
          : undefined,
      getTabArchiveAction: tabArchiveAction,
      getTabLeadingActions: chatTabLeadingActions,
      hideTabCloseItems: hideChatTabCloseItems,
      getChatReadState: chatReadState?.getChatReadState,
      onSetChatUnread: chatReadState?.onSetChatUnread,
      renderAddTabMenu: renderChatAddTabMenu,
      onAddTabClick: canCreateChatTab ? handleAddChatTab : undefined,
      tabStyle: 'fill',
      onNewTabInGroup: (groupId): void => {
        if (groupId === DEFAULT_TERMINAL_GROUP_ID) {
          void createTerminalPanel(worktreeKey, groupId);
          return;
        }
        usePanelLayoutStore.getState().addTab(worktreeKey, groupId, 'new-tab', {
          instance: { newTabId: crypto.randomUUID() },
          title: 'New tab',
        });
      },
      onQuickAddPanel: (kind, groupId): void => {
        if (kind === 'browser') {
          void createBrowserPanel(worktreeKey, groupId);
        } else {
          void createTerminalPanel(worktreeKey, groupId);
        }
      },
      addTabLabel: `New ${CHAT_UNIT_LABEL}`,
      renderTabBarForGroup,
      emptyContentForGroup: (group, actions): ReactNode =>
        group.groupId === DEFAULT_EXTRAS_GROUP_ID ? (
          <SidePanelEmptyState
            worktreeKey={worktreeKey}
            groupId={group.groupId}
            actions={actions}
            {...(effectiveAddMenuExcludeKinds !== undefined
              ? { excludeKinds: effectiveAddMenuExcludeKinds }
              : {})}
          />
        ) : undefined,
    }),
    [
      botWork,
      showsBotWork,
      layoutCanCloseTab,
      chatTabLeadingActions,
      hideChatTabCloseItems,
      handleCloseGroup,
      renderChatGroupTabBar,
      tabArchiveAction,
      canCreateChatTab,
      canManageChatTabs,
      effectiveAddMenuExcludeKinds,
      minimal,
      handleAddChatTab,
      handleExportSession,
      handleRenameChat,
      isRenamableChatTab,
      openTerminalRename,
      scopeCapabilities.chatSessionTransfer,
      scopeCapabilities.terminalRename,
      tabTitles,
      chatReadState,
      handleShareSession,
      canShareSession,
      copyFilePath,
      copyRelativeFilePath,
      fileActionsFirst,
      openFileInFileManager,
      canRevealFile,
      projectId,
      resolvedStartPage,
      renderTabBarForGroup,
      renderChatAddTabMenu,
      resolveFileTabPath,
      isBotPrimaryChatPanel,
      keepsBotPrimaryTab,
      startPageForTab,
      worktreeId,
      worktreeKey,
      canBatchClosePanelTab,
    ],
  );

  const loadingCard = gridLoading ? (
    <PanelGridLoadingCard label={loadingLabel} />
  ) : null;

  if (!modeHydrated) {
    return <>{loadingCard}</>;
  }

  return (
    <>
      {loadingCard}
      <ActivityCardRoot
        projectId={projectId}
        worktreeId={worktreeId}
        hostState={hostState}
      >
        <SharedPanelGridSurface
          projectId={projectId}
          worktreeId={worktreeId}
          hostState={hostState}
          includeAuxWindowContent={includeAuxWindowContent}
          addMenuExcludeKinds={effectiveAddMenuExcludeKinds}
          auxLayoutKeys={auxLayoutKeys}
          services={services}
          fixedTopology={minimal}
          fixedTopologyChromeForGroup={
            minimal ? minimalChromeForGroup : undefined
          }
          loadingFallback={null}
        />
      </ActivityCardRoot>
      {share.target && (
        <ShareRunModal
          chatId={share.target.chatId}
          runTitle={share.target.title}
          ownerDocument={share.target.ownerDocument}
          existingShare={share.target.existingShare}
          onClose={share.close}
          onShare={share.submit}
          checkEligibility={share.checkEligibility}
          onUnshare={share.unshare}
          onShared={share.onShared}
        />
      )}
      {exportSession.target && (
        <ExportSessionConfirmationModal
          ownerDocument={exportSession.target.ownerDocument}
          onCancel={exportSession.close}
          onConfirm={exportSession.confirm}
        />
      )}
      {chatTabRename.dialog}
      {terminalRename.dialog}
      {archiveTaskTitle !== null && (
        <ConfirmDialog
          title={
            archiveTaskTitle.trim() === '' ? (
              'Archive task?'
            ) : (
              <>
                Archive “
                <span className={POSTHOG_REPLAY_MASK_CLASS}>
                  {archiveTaskTitle.trim()}
                </span>
                ”?
              </>
            )
          }
          message="This archives the task and all of its chats. Archived chats are kept until you delete them."
          confirmLabel="Archive task"
          dataTestId="cloud-task-archive-confirm"
          confirmTestId="cloud-task-archive-confirm-button"
          busy={archiveTaskStatus === 'busy'}
          errorMessage={
            archiveTaskStatus === 'failed' ? archiveTaskFailure : null
          }
          errorRecordingDisabled
          onCancel={(): void => {
            setArchiveTaskStatus('idle');
            setArchiveTaskTitle(null);
          }}
          onConfirm={(): void => {
            setArchiveTaskStatus('busy');
            archiveCloudTask(projectId, worktreeId).then(
              () => {
                setArchiveTaskStatus('idle');
                setArchiveTaskTitle(null);
              },
              (error: unknown) => {
                setArchiveTaskFailure(cloudTaskArchiveFailure(error));
                setArchiveTaskStatus('failed');
              },
            );
          }}
        />
      )}
    </>
  );
}
