import { OrchestratorOverlay } from '@canopy/ui-app/orchestrator/OrchestratorOverlay';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import { APP_ADVISOR_DOCK_EDGE_ROOM_PX } from '@/lib/appAdvisorDockEdgeRoom';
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
/**
 * AppAdvisorWorkspaceSurface — the App Advisor popout's equivalent of
 * `StandaloneChatPage`: a full cowork-style workspace over entry-keyed
 * `(app-advisor, <workEntryId>)` chats.
 *
 * Layout: {@link AppAdvisorNav} (collapsible, width-only) beside a persistent
 * main column of {@link AppAdvisorTopBar}, {@link PanelGridSurface} keyed
 * `(app-advisor, activeWorkEntryId)`, and the shared {@link CoworkArchiveOverlay}.
 * Ask-user questions ask in the chat's composer (see `ChatInput`).
 *
 * Responsibilities:
 * - a ready/loading gate until the window's scoped store bootstrap
 *   (`startBotRendererCommands`) establishes the workspace + active entry;
 * - work-entry metadata refresh: visibility-gated 1.5s polling plus a
 *   throttled chat-event refresh (the popout does not receive main-window
 *   `standaloneChatMetaUpdated` events);
 * - plugin slash-command discovery subscription (WorktreeManager is not
 *   mounted in this renderer — previously supplied by `AppAdvisorPanel`);
 * - throttled `reportWindowUiState` reports (ids and booleans only);
 * - `includeAuxWindowContent={true}`: this renderer is the intended
 *   auxiliary-content owner (WorktreePart is not mounted here);
 * - browser panels use the main-process host-window routing and therefore
 *   have the same add-panel availability as the cowork surface.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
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
import { PanelGridSurface } from '@/components/panels/PanelGridSurface';
import type { PanelHostState } from '@/lib/panels/panel-host-context';
import { CoworkArchiveOverlay } from '@/components/standalone-chat/CoworkArchiveOverlay';
import { AppAdvisorNav } from '@/components/app-advisor/AppAdvisorNav';
import { AppAdvisorTitlebarCorner } from '@/components/app-advisor/AppAdvisorTitlebarCorner';
import { AppAdvisorTopBar } from '@/components/app-advisor/AppAdvisorTopBar';
import { BotUpdateHost } from '@/components/bots/share/BotUpdateHost';
import { DesktopBotModeIntroHost } from '@/components/bots/DesktopBotModeIntroHost';
import { useActiveCustomBot } from '@/components/bots/useBotWorkspace';
import { WorktreeGitActionError } from '@/components/github/WorktreeGitActionError';
import { AppAdvisorFloatingSurface } from '@/components/app-advisor/AppAdvisorFloatingSurface';
import { useAppAdvisorDockedBrowserFallback } from '@/components/app-advisor/useAppAdvisorDockedBrowserFallback';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import { LoadingSpinner } from '@/components/shared/loading/spinners/LoadingSpinner';
import { subscribeBrowserPanelActivation } from '@/lib/browserPanelActivation';
import { initBrowserPanelActivation } from '@/lib/panels/browser-panel-activation';
import { ensureWorktreePanelLayout } from '@/lib/panels/persistence-bridge';
import { makeWorktreePanelKey } from '@/stores/panelLayoutStore';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Minimum spacing between chat-event-driven work-entry meta refreshes. */
const CHAT_EVENT_REFRESH_THROTTLE_MS = 1000;

/** Popout fallback for persisted metadata updates sent only to the main window. */
const WORK_ENTRY_REFRESH_INTERVAL_MS = 1500;

/** Trailing-edge throttle for `reportWindowUiState` reports. */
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
  // CAN-9529: the custom Bot this surface shows, for its update notice.
  const activeCustomBot = useActiveCustomBot();
  const refreshWorkEntries = useStandaloneChatStore(
    (s) => s.refreshWorkEntries,
  );
  const activeEntryKey =
    activeWorkEntryId !== null ? `${botProjectId}/${activeWorkEntryId}` : null;
  const activeChatId = useWorktreeChatRenderState(
    activeEntryKey,
    (chatState) =>
      activeWorkEntryId !== null ? (chatState?.activeTabId ?? null) : null,
  );
  // Early access floating layout: it shows chats only, so a file tab (an
  // agent's ShowFiles, a file link) needs the full layout's panels.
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

  // The archived-container viewer is page-like: while it is open for this
  // popout, the entry-scoped top bar must not render above it (Code-page
  // parity — the viewer covers WorktreeTopBar there). The viewer overlay
  // itself renders its own titlebar drag spacer in the top bar's place.
  const containerViewerOpen = useArchivedContainersStore(
    // The shown Bot's archive viewer (BOTS-09).
    (s) => s.viewer !== null && s.viewer.workspaceId === botProjectId,
  );
  const archivedOverviewWorkspaceId = useArchivedContainersStore((s) =>
    // The shown Bot's archive overview (BOTS-09).
    s.overview?.workspaceId === botProjectId ? s.overview.workspaceId : null,
  );
  const emptyTrashConfirmationOpen = useArchivedContainersStore(
    // The shown Bot's archive (BOTS-09).
    (s) => s.emptyTrashConfirmationWorkspaceId === botProjectId,
  );
  const emptyTrashRunning = useArchivedContainersStore(
    // The shown Bot's archive (BOTS-09).
    (s) => s.emptyTrashRun?.workspaceId === botProjectId,
  );
  const lastArchivedOverviewRequest = useArchivedContainersStore(
    (s) => s.lastArchivedOverviewRequest,
  );
  // Unsaved work in App Advisor: unsent chat work (`hasUnsentChatDraft`) or a
  // file tab's unsaved edits. Reported so the main process keeps this page
  // instead of remaking it, which would lose that work.
  const hasUnsentChatWork = useChatStore(hasUnsentChatDraft);
  const fileTabIds = useChatStore((s) =>
    Object.values(s.worktreeChats)
      .flatMap((chats) => chats.tabs)
      .filter((tab) => tab.kind === 'file')
      .map((tab) => tab.id)
      .join('\n'),
  );
  // Re-renders as file sessions change, so the dirty check below is current.
  useDesktopFileSessionRevision();
  const hasDirtyFile =
    fileTabIds !== '' &&
    fileTabIds
      .split('\n')
      .some((tabId) => desktopFileSessionController.isDirty(tabId));
  const hasUnsentDraft = hasUnsentChatWork || hasDirtyFile;

  // ---------------------------------------------------------------------------
  // Scoped store bootstrap
  // ---------------------------------------------------------------------------
  // The window starts the scope once main's held open requests ran
  // (`startBotRendererCommands`, CAN-7405): showing the default Bot at mount
  // would create the Orchestrator's first entry under a new Bot's open.

  // ---------------------------------------------------------------------------
  // Nav collapse persistence (`PreferencesData.appAdvisorNavCollapsed`)
  // ---------------------------------------------------------------------------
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
        .catch(() => {
          // Collapse persistence is best-effort.
        });
      return next;
    });
  }, []);

  // Page-shell state for panel content. App Advisor mirrors cowork: no
  // scripts/hooks settings tabs.
  const startNewChat = useStandaloneChatStore((s) => s.startNewChat);
  // Tab-strip `+`: the standalone flow (empty-tab reuse, model defaults,
  // archive-overlay dismissal), then the resulting chat's panel lands in the
  // group whose `+` was clicked rather than the bridge's MRU placement.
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

  const hostState = useMemo<PanelHostState>(
    () => ({ viewModeReady: true }),
    [],
  );

  // ---------------------------------------------------------------------------
  // Discovery events (WorktreeManager/AppAdvisorPanel are not mounted here)
  // ---------------------------------------------------------------------------
  const subscribeToDiscoveryEvents = useProjectsStore(
    (s) => s.subscribeToDiscoveryEvents,
  );
  useEffect(() => {
    return subscribeToDiscoveryEvents();
  }, [subscribeToDiscoveryEvents]);

  // Throttled refresh when agent activity starts in this workspace. Persisted
  // changes are event-driven through standaloneChat.onMetaUpdated.
  const lastEventRefreshAtRef = useRef(0);
  useEffect(() => {
    const unsubscribe = subscribeToChatEvents((event) => {
      // The shown Bot only: this surface refreshes its own entry list.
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
      void refreshWorkEntries(botProjectId).catch(() => {
        // Metadata refresh failures should not break the surface.
      });
    });
    return unsubscribe;
  }, [refreshWorkEntries, botProjectId]);

  // Main-side metadata writes currently notify only the main renderer. Keep
  // this separate popout current without refreshing while it is hidden.
  useEffect(() => {
    const interval = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      void refreshWorkEntries(botProjectId).catch(() => {
        // Metadata refresh failures should not break the surface.
      });
    }, WORK_ENTRY_REFRESH_INTERVAL_MS);
    return (): void => {
      window.clearInterval(interval);
    };
  }, [refreshWorkEntries, botProjectId]);

  // ---------------------------------------------------------------------------
  // Readiness
  // ---------------------------------------------------------------------------
  const ready =
    initialized &&
    // Mounted for whichever Bot the route names (BOTS-09).
    scopedWorkspaceId === botProjectId &&
    activeWorkEntryId !== null;
  // As on the Cowork page, the grid waits for the shown Task's first tab
  // load. A grid mounted earlier records that load as the person's own
  // layout change, so main never reuses the untouched Task for the next New
  // chat and empty Tasks pile up (CAN-8689).
  const activeEntryLoading = useStandaloneChatStore(
    selectActiveWorkEntryLoading,
  );
  const gridReady = ready && !activeEntryLoading;

  // ---------------------------------------------------------------------------
  // Current-UI-state reports (§ locked ids-and-booleans contract). Reports the
  // initial state after readiness and subsequent SEMANTIC changes — not
  // animation frames or message updates — through a trailing-edge throttle.
  // ---------------------------------------------------------------------------
  const groupEditorId = useCurrentUiStateStore((state) => {
    const slice = state.slices['sidebar.itemGroupEditor.app-advisor'];
    return slice &&
      typeof slice === 'object' &&
      !Array.isArray(slice) &&
      typeof slice.groupId === 'string'
      ? slice.groupId
      : null;
  });
  // The nav's bulk removal dialog reports into this window's store; main
  // only reads the main window's, so it crosses with the window report.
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
    // Main reads these as the Orchestrator's; a custom Bot reports none.
    const defaultBot = botProjectId === APP_ADVISOR_PROJECT_ID;
    const state: AppAdvisorWindowUiState = {
      // The shown custom Bot, so the main window's sidebar row and top bar
      // follow it (BOTS-09).
      botId: customBotIdForProject(botProjectId),
      activeWorkEntryId: defaultBot ? activeWorkEntryId : null,
      activeChatId: defaultBot ? activeChatId : null,
      // Any Bot's selected entry, for the mirror's seen rule (CAN-9868).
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
        // Reports are best-effort. A failed one is sent again by the next
        // effect run unless a newer report has gone out since (CAN-9868).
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

  // Early access: the window can be a small floating chat (see
  // `floating-layout.ts` in main); the full window keeps the nav and panels.
  const floating = useAppAdvisorStore((s) => s.layout === 'floating');
  // Docked: the Orchestrator page in the main window's content area, beside
  // the main sidebar, under the main window's top bar for it. It draws only
  // the panel grid, in the main window's card layout.
  const docked = useAppAdvisorStore((s) => s.layout === 'docked');
  // The archive views (the archived overview, its viewer, and the Empty
  // trash confirmation) only render in the full window, so one opened while
  // the person uses the floating panel expands App Advisor there. An open
  // request for one already lands in the full window (main), keeping its
  // background and focus options; one made while App Advisor is hidden or
  // the person works elsewhere waits for the next open instead of showing
  // and focusing it (CAN-1993).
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

  // A Bot this window does not show mounts no grid in any layout (BOTS-09),
  // so its agent's browser would queue until it timed out. Load that Bot's
  // entry layout for the activation bridge to land the browser in, and leave
  // the window where it is. The shown Bot's grid loads its own layout.
  useEffect(() => {
    initBrowserPanelActivation();
    return subscribeBrowserPanelActivation((target): void => {
      if (!isBotProjectId(target.projectId)) return;
      if (target.projectId === botProjectId) return;
      void ensureWorktreePanelLayout(
        makeWorktreePanelKey(target.projectId, target.worktreeId),
      ).catch((error: unknown) => {
        reportClientAppError(error);
      });
    });
  }, [botProjectId]);

  // Browser panels open through the grid's activation bridge, which the
  // floating layout does not mount. Install the bridge so a request made
  // while floating queues until the full layout's grid loads its layout,
  // and expand App Advisor there to show it.
  useEffect(() => {
    if (!floating) return;
    initBrowserPanelActivation();
    return subscribeBrowserPanelActivation((target): void => {
      // Only for a request that asks for the user's attention, while the
      // panel shows: an agent's background open (focus: false) or one made
      // while App Advisor is closed queues for the next time the full
      // layout opens, without popping it up or taking focus (CAN-1993).
      // The shown Bot only; another Bot's browser is handled above.
      if (target.projectId !== botProjectId) return;
      if (target.focus !== false && useAppAdvisorStore.getState().open) {
        // Browser panels show in the separate window, which hosts their
        // native views.
        useAppAdvisorStore.getState().openSeparateWindow();
        return;
      }
      // Floating mounts no grid, so load the entry's panel layout for the
      // activation bridge to land the browser in, instead of timing out.
      void ensureWorktreePanelLayout(
        makeWorktreePanelKey(botProjectId, target.worktreeId),
      ).catch(() => undefined);
    });
  }, [floating, botProjectId]);

  // Docked, the grid lands a browser panel, but its native view lives in the
  // separate window: a browser the person asks to see moves App Advisor there.
  useAppAdvisorDockedBrowserFallback(docked, botProjectId, activeWorkEntryId);

  // A file tab the person selects in the open chat while floating expands
  // App Advisor to the full layout, where its panel shows. A file an agent
  // opens while the person works elsewhere stays a tab for later, without
  // pulling Canopy forward (CAN-1993). Opening floating on a file tab the
  // full layout left active is not a request for it either: the panel shows
  // the entry's chat instead.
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
    // Back to the chat the person had open, while it is still a chat tab.
    const previousChatId = sameEntry
      ? useChatStore
          .getState()
          .worktreeChats[
            `${botProjectId}/${activeWorkEntryId}`
          ]?.tabs.find((tab) => tab.id === previous.tabId && tab.kind !== 'file')
          ?.id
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

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------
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
  if (docked) {
    // The main window's frame: the same inset cards as a worktree or cowork
    // chat under its top bar (`data-main-frame='split'` in globals.css). The
    // top bar, sidebar and window material are the main window's own.
    return (
      <div
        className="relative flex h-full min-h-0 w-full flex-1 overflow-hidden"
        data-testid="app-advisor-workspace-surface"
        data-layout="docked"
        data-window-layout="inset"
      >
        <main
          className="relative flex min-w-0 flex-1 flex-col"
          data-main-frame="split"
          data-main-frame-under-host-bar=""
        >
          {ready && !containerViewerOpen && (
            <>
              {/* CAN-9529: a shared Bot copy's "Update available". */}
              {activeCustomBot !== null && (
                <BotUpdateHost
                  key={activeCustomBot.botId}
                  botId={activeCustomBot.botId}
                />
              )}
              {/* CAN-10161: the one-time "switch to Autopilot?" card. */}
              {activeCustomBot !== null && (
                <DesktopBotModeIntroHost
                  key={`intro-${activeCustomBot.botId}`}
                  botId={activeCustomBot.botId}
                  botName={activeCustomBot.name}
                />
              )}
              <WorktreeGitActionError
                projectId={botProjectId}
                worktreeId={activeWorkEntryId}
              />
            </>
          )}
          <section
            className="relative flex min-h-55 min-w-0 flex-1 flex-col overflow-hidden"
            // The host's slot starts this far above the cards' place, so
            // their top edge line is inside this view and not clipped.
            style={{ paddingTop: APP_ADVISOR_DOCK_EDGE_ROOM_PX }}
          >
            {/* That room covers the bottom of the main window's top bar,
                where the window drags: it drags here too. */}
            <div
              aria-hidden="true"
              className="electron-drag absolute inset-x-0 top-0"
              style={{ height: APP_ADVISOR_DOCK_EDGE_ROOM_PX }}
              data-testid="app-advisor-dock-edge-drag"
            />
            {gridReady ? (
              <>
                <PanelGridSurface
                  key={`${botProjectId}/${activeWorkEntryId}`}
                  projectId={botProjectId}
                  worktreeId={activeWorkEntryId}
                  hostState={hostState}
                  includeAuxWindowContent={true}
                  onNewChatTab={handleTabStripNewChat}
                  // The top bar above is the main window's, in another
                  // renderer: the Activity button rides the tab strip, and
                  // so does the restore of this Task's archived chats.
                  activityToggleInTabStrip={true}
                  archivedChatsInTabStrip={true}
                />
                <CoworkArchiveOverlay surface="app-advisor" />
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
      // The main window's inset layout (globals.css): the nav and top bar sit
      // on the window material and each panel group below is its own card.
      className="app-window-material relative flex h-full min-h-0 w-full flex-1 overflow-hidden"
      data-testid="app-advisor-workspace-surface"
      data-window-layout="inset"
      data-sidebar-hidden={navCollapsed ? 'true' : undefined}
    >
      <AppAdvisorNav collapsed={navCollapsed} />
      {/* The main column stays mounted across nav collapse/expand — the nav
          changes width only. */}
      <main
        className="relative flex min-w-0 flex-1 flex-col"
        data-main-frame="split"
      >
        {ready && !containerViewerOpen && (
          <>
            <AppAdvisorTopBar navCollapsed={navCollapsed} />
            {/* CAN-9529: a shared Bot copy's "Update available". */}
            {activeCustomBot !== null && (
              <BotUpdateHost
                key={activeCustomBot.botId}
                botId={activeCustomBot.botId}
              />
            )}
            {/* CAN-10161: the one-time "switch to Autopilot?" card. */}
            {activeCustomBot !== null && (
              <DesktopBotModeIntroHost
                key={`intro-${activeCustomBot.botId}`}
                botId={activeCustomBot.botId}
                botName={activeCustomBot.name}
              />
            )}
            {/* A failed git or GitHub action from this work entry's chats (a
                watched pull request that couldn't open), under the bar as on
                the worktree page. */}
            <WorktreeGitActionError
              projectId={botProjectId}
              worktreeId={activeWorkEntryId}
            />
          </>
        )}
        <OrchestratorOverlay extent="workspace" testId="app-advisor-content">
          {gridReady ? (
            <>
              <PanelGridSurface
                key={`${botProjectId}/${activeWorkEntryId}`}
                projectId={botProjectId}
                worktreeId={activeWorkEntryId}
                hostState={hostState}
                includeAuxWindowContent={true}
                onNewChatTab={handleTabStripNewChat}
              />
              <CoworkArchiveOverlay surface="app-advisor" />
            </>
          ) : (
            <div
              className="flex flex-1 items-center justify-center"
              data-testid="app-advisor-workspace-loading"
            >
              <div className="flex flex-col items-center gap-3 fg-secondary">
                <LoadingSpinner tone="secondary" />
                <span className="text-s">Loading {ORCHESTRATOR_LABEL}…</span>
              </div>
            </div>
          )}
        </OrchestratorOverlay>
      </main>
      {/* Rendered LAST so its drag region and buttons paint above the nav
          and top bar (later drag rects beat earlier ones in Electron). */}
      <AppAdvisorTitlebarCorner
        collapsed={navCollapsed}
        onToggleCollapsed={handleToggleNavCollapsed}
        onOpenSettings={onOpenSettings}
      />
    </div>
  );
}

/** The nav's open batch removal dialog slice, or `null` when closed. */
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
