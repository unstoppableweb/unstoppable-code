import { OrchestratorOverlay } from '@canopy/ui-app/orchestrator/OrchestratorOverlay';
import { OrchestratorName } from '@canopy/ui-app/orchestrator/OrchestratorName';
import { hasUnsentChatDraft } from '@/stores/chat/tab-utils';
import {
  desktopFileSessionController,
  useDesktopFileSessionRevision,
} from '@/lib/file-viewer/desktop-file-session-controller';
import { useCurrentUiStateStore } from '@/stores/currentUiStateStore';
import { useActiveBotProjectId } from '@/lib/bots/active-bot';
import { customBotIdForProject } from '@/lib/bots/bot-workspace';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import type { PanelTabBarProps } from '@canopy/ui-shared/components/panels';
import { subscribeToChatEvents } from '@/lib/chatEventFanout';
import {
  APP_ADVISOR_PROJECT_ID,
  type AppAdvisorJson,
  type AppAdvisorWindowBatchRemovalDialog,
  type AppAdvisorWindowUiState,
} from '@canopy/desktop-shared/types';
import { useChatStore, useWorktreeChatRenderState } from '@/stores/chatStore';
import {
  selectActiveWorkEntryLoading,
  useStandaloneChatStore,
} from '@/stores/standaloneChatStore';
import { placeActiveStandaloneChatInGroup } from '@/lib/panels/startChatInGroup';
import { useArchivedContainersStore } from '@/stores/archivedContainersStore';
import { useProjectsStore } from '@/stores/projectsStore';
import {
  AppAdvisorPanelGrid,
  AppAdvisorTitlebarSpacer,
} from './AppAdvisorPanelGrid';
import type { PanelHostState } from '@/lib/panels/panel-host-context';
import { useCoworkArchiveOverlayOpen } from '@/components/standalone-chat/coworkArchiveOverlayState';
import { CoworkArchiveOverlay } from '@/components/standalone-chat/CoworkArchiveOverlay';
import { AppAdvisorNav } from '@/components/app-advisor/AppAdvisorNav';
import { AppAdvisorTitlebarCorner } from '@/components/app-advisor/AppAdvisorTitlebarCorner';
import { BotUpdateHost } from '@/components/bots/share/BotUpdateHost';
import { BotConversationTabBar } from '@/components/bots/BotConversationTabBar';
import {
  startBotChatBesidePrimary,
  useBotConversationStripShown,
} from '@/components/bots/useBotStripConversations';
import {
  useActiveCustomBot,
  useActivePrimaryPresentationBot,
} from '@/components/bots/useBotWorkspace';
import { AppAdvisorFloatingSurface } from '@/components/app-advisor/AppAdvisorFloatingSurface';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import { selectBotWorkDialog } from '@/stores/botWorkPanelStore';
import { LoadingSpinner } from '@/components/shared/loading/spinners/LoadingSpinner';
import { subscribeBrowserPanelActivation } from '@/lib/browserPanelActivation';
import { initBrowserPanelActivation } from '@/lib/panels/browser-panel-activation';
import { ensureWorktreePanelLayout } from '@/lib/panels/persistence-bridge';
import { makeWorktreePanelKey } from '@/stores/panelLayoutStore';

const renderBotChatGroupTabBar = (props: PanelTabBarProps): ReactNode => (
  <BotConversationTabBar bar={props} />
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const CHAT_EVENT_REFRESH_THROTTLE_MS = 1000;

const WORK_ENTRY_REFRESH_INTERVAL_MS = 1500;

const UI_STATE_REPORT_THROTTLE_MS = 250;

export interface AppAdvisorWorkspaceSurfaceProps {
  settingsModalOpen: boolean;
  onOpenSettings: () => void;
}

export function AppAdvisorWorkspaceSurface({
  settingsModalOpen,
  onOpenSettings,
}: AppAdvisorWorkspaceSurfaceProps): JSX.Element {
  const initialized = useStandaloneChatStore((s) => s.initialized);
  const scopedWorkspaceId = useStandaloneChatStore((s) => s.scopedWorkspaceId);
  const activeWorkEntryId = useStandaloneChatStore((s) => s.activeWorkEntryId);
  const botProjectId = useActiveBotProjectId();
  const activeCustomBot = useActiveCustomBot();
  const refreshWorkEntries = useStandaloneChatStore(
    (s) => s.refreshWorkEntries,
  );
  const activeEntryKey =
    activeWorkEntryId !== null ? `${botProjectId}/${activeWorkEntryId}` : null;
  const activeChatId = useWorktreeChatRenderState(activeEntryKey, (chatState) =>
    activeWorkEntryId !== null ? (chatState?.activeTabId ?? null) : null,
  );
  useEffect(() => {
    selectBotWorkDialog(null);
  }, [activeChatId]);
  const activeTabIsFile = useWorktreeChatRenderState(
    activeEntryKey,
    (chatState) =>
      chatState?.tabs.find((tab) => tab.id === chatState.activeTabId)?.kind ===
      'file',
  );
  const firstChatTabId = useWorktreeChatRenderState(
    activeEntryKey,
    (chatState) => chatState?.tabs.find((tab) => tab.kind !== 'file')?.id,
  );

  const containerViewerOpen = useArchivedContainersStore(
    (s) => s.viewer !== null && s.viewer.workspaceId === botProjectId,
  );
  const archivedOverviewWorkspaceId = useArchivedContainersStore((s) =>
    s.overview?.workspaceId === botProjectId ? s.overview.workspaceId : null,
  );
  const emptyTrashConfirmationOpen = useArchivedContainersStore(
    (s) => s.emptyTrashConfirmationWorkspaceId === botProjectId,
  );
  const emptyTrashRunning = useArchivedContainersStore(
    (s) => s.emptyTrashRun?.workspaceId === botProjectId,
  );
  const lastArchivedOverviewRequest = useArchivedContainersStore(
    (s) => s.lastArchivedOverviewRequest,
  );
  const hasUnsentChatWork = useChatStore(hasUnsentChatDraft);
  const fileTabIds = useChatStore((s) =>
    Object.values(s.worktreeChats)
      .flatMap((chats) => chats.tabs)
      .filter((tab) => tab.kind === 'file')
      .map((tab) => tab.id)
      .join('\n'),
  );
  useDesktopFileSessionRevision();
  const hasDirtyFile =
    fileTabIds !== '' &&
    fileTabIds
      .split('\n')
      .some((tabId) => desktopFileSessionController.isDirty(tabId));
  const hasUnsentDraft = hasUnsentChatWork || hasDirtyFile;

  const [navCollapsed, setNavCollapsed] = useState<boolean>(false);
  useEffect(() => {
    let cancelled = false;
    void window.api
      .loadPreferences()
      .then((prefs) => {
        if (!cancelled) {
          setNavCollapsed(prefs.appAdvisorNavCollapsed === true);
        }
      })
      .catch(() => undefined);
    return (): void => {
      cancelled = true;
    };
  }, []);
  const handleToggleNavCollapsed = useCallback((): void => {
    setNavCollapsed((current) => {
      const next = !current;
      void window.api
        .savePreferences({ appAdvisorNavCollapsed: next })
        .catch(() => {});
      return next;
    });
  }, []);

  const startNewChat = useStandaloneChatStore((s) => s.startNewChat);
  const handleTabStripNewChat = useCallback(
    (groupId: string): void => {
      void startNewChat().then(() => {
        const entryId = useStandaloneChatStore.getState().activeWorkEntryId;
        if (entryId === null) return;
        placeActiveStandaloneChatInGroup(`${botProjectId}/${entryId}`, groupId);
      });
    },
    [startNewChat, botProjectId],
  );
  const stripBot = useActivePrimaryPresentationBot();
  const handleDockedTabStripNewChat = useCallback(
    (groupId: string): void => {
      if (stripBot === null) {
        handleTabStripNewChat(groupId);
        return;
      }
      void startBotChatBesidePrimary();
    },
    [stripBot, handleTabStripNewChat],
  );

  const hostState = useMemo<PanelHostState>(
    () => ({ viewModeReady: true }),
    [],
  );

  const subscribeToDiscoveryEvents = useProjectsStore(
    (s) => s.subscribeToDiscoveryEvents,
  );
  useEffect(() => {
    return subscribeToDiscoveryEvents();
  }, [subscribeToDiscoveryEvents]);

  const lastEventRefreshAtRef = useRef(0);
  useEffect(() => {
    const unsubscribe = subscribeToChatEvents((event) => {
      if (event.projectId !== botProjectId) {
        return;
      }
      if (!isRecord(event.data)) {
        return;
      }
      if (event.data.type !== 'system') {
        return;
      }
      const now = Date.now();
      if (
        now - lastEventRefreshAtRef.current <
        CHAT_EVENT_REFRESH_THROTTLE_MS
      ) {
        return;
      }
      lastEventRefreshAtRef.current = now;
      void refreshWorkEntries(botProjectId).catch(() => {});
    });
    return unsubscribe;
  }, [refreshWorkEntries, botProjectId]);

  useEffect(() => {
    const interval = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      void refreshWorkEntries(botProjectId).catch(() => {});
    }, WORK_ENTRY_REFRESH_INTERVAL_MS);
    return (): void => {
      window.clearInterval(interval);
    };
  }, [refreshWorkEntries, botProjectId]);

  const ready =
    initialized &&
    scopedWorkspaceId === botProjectId &&
    activeWorkEntryId !== null;
  const activeEntryLoading = useStandaloneChatStore(
    selectActiveWorkEntryLoading,
  );
  const gridReady = ready && !activeEntryLoading;

  const groupEditorId = useCurrentUiStateStore((state) => {
    const slice = state.slices['sidebar.itemGroupEditor.app-advisor'];
    return slice &&
      typeof slice === 'object' &&
      !Array.isArray(slice) &&
      typeof slice.groupId === 'string'
      ? slice.groupId
      : null;
  });
  const batchRemovalDialogSlice = useCurrentUiStateStore(
    (state) => state.slices['appAdvisor.batchRemovalDialog'],
  );
  const batchRemovalDialog = useMemo(
    () => readBatchRemovalDialog(batchRemovalDialogSlice),
    [batchRemovalDialogSlice],
  );
  const reportTimerRef = useRef<number | null>(null);
  const lastReportedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!ready) return;
    const defaultBot = botProjectId === APP_ADVISOR_PROJECT_ID;
    const state: AppAdvisorWindowUiState = {
      botId: customBotIdForProject(botProjectId),
      activeWorkEntryId: defaultBot ? activeWorkEntryId : null,
      activeChatId: defaultBot ? activeChatId : null,
      shownWorkEntryId: activeWorkEntryId,
      navCollapsed,
      groupEditorId,
      settingsModalOpen,
      archivedOverviewOpen: archivedOverviewWorkspaceId !== null,
      archivedOverviewWorkspaceId,
      emptyTrashConfirmationOpen,
      emptyTrashRunning,
      lastArchivedOverviewRequestId:
        lastArchivedOverviewRequest?.requestId ?? null,
      lastArchivedOverviewConfirmationOpened:
        lastArchivedOverviewRequest?.confirmationOpened ?? null,
      hasUnsentDraft,
      batchRemovalDialog,
    };
    const serialized = JSON.stringify(state);
    if (serialized === lastReportedRef.current) return;
    if (reportTimerRef.current !== null) {
      window.clearTimeout(reportTimerRef.current);
    }
    reportTimerRef.current = window.setTimeout(() => {
      reportTimerRef.current = null;
      lastReportedRef.current = serialized;
      void window.api.appAdvisor.reportWindowUiState(state).catch(() => {
        if (lastReportedRef.current === serialized) {
          lastReportedRef.current = null;
        }
      });
    }, UI_STATE_REPORT_THROTTLE_MS);
    return (): void => {
      if (reportTimerRef.current !== null) {
        window.clearTimeout(reportTimerRef.current);
        reportTimerRef.current = null;
      }
    };
  }, [
    ready,
    botProjectId,
    activeWorkEntryId,
    activeChatId,
    navCollapsed,
    groupEditorId,
    settingsModalOpen,
    archivedOverviewWorkspaceId,
    emptyTrashConfirmationOpen,
    emptyTrashRunning,
    lastArchivedOverviewRequest,
    hasUnsentDraft,
    batchRemovalDialog,
  ]);

  const floating = useAppAdvisorStore((s) => s.layout === 'floating');
  const docked = useAppAdvisorStore((s) => s.layout === 'docked');
  useBotConversationStripShown(docked && stripBot !== null);
  const archiveOpen = useCoworkArchiveOverlayOpen('app-advisor');
  const archiveViewRequested =
    archivedOverviewWorkspaceId !== null ||
    containerViewerOpen ||
    emptyTrashConfirmationOpen;
  const appAdvisorOpen = useAppAdvisorStore((s) => s.open);
  useEffect(() => {
    if (
      floating &&
      archiveViewRequested &&
      appAdvisorOpen &&
      document.hasFocus()
    ) {
      useAppAdvisorStore.getState().expandDialog();
    }
  }, [floating, archiveViewRequested, appAdvisorOpen]);

  useEffect(() => {
    initBrowserPanelActivation();
    return subscribeBrowserPanelActivation((target): void => {
      if (!isBotProjectId(target.projectId)) return;
      if (
        target.projectId === botProjectId &&
        target.worktreeId ===
          useStandaloneChatStore.getState().activeWorkEntryId
      )
        return;
      void ensureWorktreePanelLayout(
        makeWorktreePanelKey(target.projectId, target.worktreeId),
      ).catch((error: unknown) => {
        reportClientAppError(error);
      });
    });
  }, [botProjectId]);

  useEffect(() => {
    if (!floating) return;
    initBrowserPanelActivation();
    return subscribeBrowserPanelActivation((target): void => {
      if (target.projectId !== botProjectId) return;
      if (target.focus !== false && useAppAdvisorStore.getState().open) {
        useAppAdvisorStore.getState().expandDialog();
        return;
      }
      void ensureWorktreePanelLayout(
        makeWorktreePanelKey(botProjectId, target.worktreeId),
      ).catch(() => undefined);
    });
  }, [floating, botProjectId]);

  const floatingTabRef = useRef<{
    entryId: string | null;
    tabId: string | null;
  } | null>(null);
  useEffect(() => {
    const previous = floatingTabRef.current;
    floatingTabRef.current = floating
      ? { entryId: activeWorkEntryId, tabId: activeChatId }
      : null;
    if (!floating || !activeTabIsFile || activeWorkEntryId === null) return;
    const sameEntry =
      previous !== null && previous.entryId === activeWorkEntryId;
    if (sameEntry && previous.tabId === activeChatId) return;
    if (sameEntry && document.hasFocus()) {
      useAppAdvisorStore.getState().expandDialog();
      return;
    }
    const previousChatId = sameEntry
      ? useChatStore
          .getState()
          .worktreeChats[`${botProjectId}/${activeWorkEntryId}`]?.tabs.find(
            (tab) => tab.id === previous.tabId && tab.kind !== 'file',
          )?.id
      : undefined;
    const chatId = previousChatId ?? firstChatTabId;
    if (chatId !== undefined) {
      useChatStore.getState().switchTab(chatId, {
        projectId: botProjectId,
        worktreeId: activeWorkEntryId,
      });
    }
  }, [
    floating,
    activeWorkEntryId,
    activeChatId,
    activeTabIsFile,
    firstChatTabId,
    botProjectId,
  ]);

  if (floating) {
    return (
      <div
        className="relative flex h-full min-h-0 w-full flex-1 overflow-hidden"
        data-testid="app-advisor-workspace-surface"
        data-layout="floating"
      >
        <AppAdvisorFloatingSurface
          ready={ready}
          activeWorkEntryId={activeWorkEntryId}
          activeChatId={activeChatId}
        />
      </div>
    );
  }
  const frameClassName = archiveOpen
    ? 'relative flex min-w-0 flex-1 flex-col overflow-hidden'
    : 'relative flex min-w-0 flex-1 flex-col';
  if (docked) {
    return (
      <div
        className="relative flex h-full min-h-0 w-full flex-1 overflow-hidden"
        data-testid="app-advisor-workspace-surface"
        data-layout="docked"
        data-window-layout="inset"
      >
        <main
          className={frameClassName}
          data-main-frame={archiveOpen ? 'card' : 'split'}
        >
          {ready && !containerViewerOpen && (
            <>
              {activeCustomBot !== null && (
                <BotUpdateHost
                  key={activeCustomBot.botId}
                  botId={activeCustomBot.botId}
                  name={activeCustomBot.name}
                />
              )}
            </>
          )}
          <section
            data-worktree-grid=""
            className="relative flex min-h-55 min-w-0 flex-1 flex-col overflow-hidden"
          >
            {gridReady ? (
              <>
                <AppAdvisorPanelGrid
                  reserveCorner={false}
                  onOpenSettings={onOpenSettings}
                  key={`${botProjectId}/${activeWorkEntryId}`}
                  projectId={botProjectId}
                  worktreeId={activeWorkEntryId}
                  hostState={hostState}
                  includeAuxWindowContent={true}
                  onNewChatTab={handleDockedTabStripNewChat}
                  {...(stripBot === null
                    ? {}
                    : { renderChatGroupTabBar: renderBotChatGroupTabBar })}
                />
                <CoworkArchiveOverlay surface="app-advisor" leading={null} />
              </>
            ) : (
              <div
                className="flex flex-1 items-center justify-center"
                data-testid="app-advisor-workspace-loading"
              >
                <LoadingSpinner tone="secondary" />
              </div>
            )}
          </section>
        </main>
      </div>
    );
  }
  return (
    <div
      className="app-window-material relative flex h-full min-h-0 w-full flex-1 overflow-hidden"
      data-testid="app-advisor-workspace-surface"
      data-window-layout="inset"
      data-sidebar-hidden={navCollapsed ? 'true' : undefined}
    >
      <AppAdvisorNav collapsed={navCollapsed} />
      <main
        className={frameClassName}
        data-main-frame={archiveOpen ? 'card' : 'split'}
      >
        {ready && !containerViewerOpen && (
          <>
            {activeCustomBot !== null && (
              <BotUpdateHost
                key={activeCustomBot.botId}
                botId={activeCustomBot.botId}
                name={activeCustomBot.name}
              />
            )}
          </>
        )}
        <OrchestratorOverlay extent="workspace" testId="app-advisor-content">
          {gridReady ? (
            <>
              <AppAdvisorPanelGrid
                reserveCorner={navCollapsed}
                onOpenSettings={onOpenSettings}
                key={`${botProjectId}/${activeWorkEntryId}`}
                projectId={botProjectId}
                worktreeId={activeWorkEntryId}
                hostState={hostState}
                includeAuxWindowContent={true}
                onNewChatTab={handleTabStripNewChat}
              />
              <CoworkArchiveOverlay
                surface="app-advisor"
                leading={
                  navCollapsed ? (
                    <AppAdvisorTitlebarSpacer reserveCorner />
                  ) : null
                }
              />
            </>
          ) : (
            <div
              className="flex flex-1 items-center justify-center"
              data-testid="app-advisor-workspace-loading"
            >
              <div className="flex flex-col items-center gap-3 fg-secondary">
                <LoadingSpinner tone="secondary" />
                <span className="text-s">
                  Loading <OrchestratorName />…
                </span>
              </div>
            </div>
          )}
        </OrchestratorOverlay>
      </main>
      <AppAdvisorTitlebarCorner
        collapsed={navCollapsed}
        onToggleCollapsed={handleToggleNavCollapsed}
        onOpenSettings={onOpenSettings}
      />
    </div>
  );
}

function readBatchRemovalDialog(
  slice: AppAdvisorJson | undefined,
): AppAdvisorWindowBatchRemovalDialog | null {
  if (
    slice === null ||
    typeof slice !== 'object' ||
    Array.isArray(slice) ||
    slice.open !== true
  ) {
    return null;
  }
  const { mode, phase, count } = slice;
  if (
    (mode !== 'archive' && mode !== 'delete') ||
    (phase !== 'confirm' && phase !== 'running' && phase !== 'results') ||
    typeof count !== 'number'
  ) {
    return null;
  }
  return { open: true, mode, count, phase };
}
