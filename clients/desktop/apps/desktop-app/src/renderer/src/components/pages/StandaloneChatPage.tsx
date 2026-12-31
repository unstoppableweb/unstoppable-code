import { Surface } from '@canopy/ui-shared/components';
import { DesktopErrorBanner } from '@/components/shared/DesktopErrorBanner';
import { PageTitlebar } from '@/components/shared/PageTitlebar';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useSyncExternalStore,
  type JSX,
} from 'react';
import { subscribeToChatEvents } from '@/lib/chatEventFanout';
import { useChatStore, useWorktreeChatRenderState } from '@/stores/chatStore';
import {
  selectActiveWorkEntryLoading,
  useStandaloneChatStore,
} from '@/stores/standaloneChatStore';
import { reportRendererConsoleError } from '@/lib/renderer-error-logging';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  isMainContentCovered,
  subscribeMainContentCover,
} from '@/stores/mainContentCover';
import { placeActiveStandaloneChatInGroup } from '@/lib/panels/startChatInGroup';
import { getSidebarScopingContext } from '@/components/sidebar/useSidebarScopingContext';
import { useProjectsStore } from '@/stores/projectsStore';
import { canNavigateToWorktreeFromSidebarItems } from '@/lib/worktreeNavigation';
import {
  getCoworkActivityStatus,
  shouldAcknowledgeCoworkTarget,
  shouldReassertRetainedCoworkEntryOnPageMount,
  selectionBelongsToContext,
  shouldRestorePreviousWorktreeAfterCoworkPageUnmount,
} from '@/lib/standaloneChatSelection';
import { StandaloneColdStartEmptyState } from '@/components/standalone-chat/StandaloneColdStartEmptyState';
import { CoworkArchiveOverlay } from '@/components/standalone-chat/CoworkArchiveOverlay';
import {
  sweepCoworkArchives,
  whenNoWorkEntryLoads,
} from '@/components/pages/cowork-archive-sweep';
import { useCoworkArchiveOverlayOpen } from '@/components/standalone-chat/coworkArchiveOverlayState';
import { useNavigationStore } from '@/stores/navigationStore';
import { CoworkPanelGrid } from '@/components/panels/CoworkPanelGrid';
import { WorkspaceActionsPopover } from '@/components/panels/WorkspaceLayoutControls';
import { useCoworkWorkspaceIdentity } from '@/lib/cowork-workspace-identity';
import { POSTHOG_REPLAY_MASK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import type { PanelHostState } from '@/lib/panels/panel-host-context';
import { PanelGridLoadingCard } from '@canopy/ui-shared/components/panels';
import { isCoworkChatTarget } from '@/lib/cowork';
import type { WorktreeSelection } from '@canopy/desktop-shared/types';
import {
  CopyDetailsButton,
  Notice,
  NoticeButton,
} from '@canopy/ui-shared/components';
import {
  CHAT_STATE_LOAD_ERROR_HEADING,
  CHAT_STATE_REFRESH_RETRY_LABEL,
} from '@/stores/chat/revisioned-copy';
import { ensureCloudScopeLifecycle } from '@/cloud-chats/cloud-scope-lifecycle';
import { useReportOpenCloudTask } from '@/cloud-chats/cloud-chat-ui-state';
import { useCoworkProjectReachable } from '@/lib/cowork-directory';
import { draftHasContent } from '@/lib/chat-draft-content';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const CHAT_EVENT_REFRESH_THROTTLE_MS = 1000;

const CHATS_LOADING_LABEL = 'Loading chats…';

export function StandaloneChatPage(): JSX.Element {
  const initialize = useStandaloneChatStore((s) => s.initialize);
  const activeChatProjectId = useStandaloneChatStore(
    (s) => s.activeChatProjectId,
  );
  const activeWorkEntryId = useStandaloneChatStore((s) => s.activeWorkEntryId);
  useReportOpenCloudTask(activeChatProjectId, activeWorkEntryId);
  const orgDefaultChatsError = useStandaloneChatStore(
    (s) => s.orgDefaultChatsError,
  );
  const createWorkEntryInProject = useStandaloneChatStore(
    (s) => s.createWorkEntryInProject,
  );
  const archiveOverlayChatId = useStandaloneChatStore(
    (s) => s.archiveOverlayChatId,
  );
  const refreshWorkEntries = useStandaloneChatStore(
    (s) => s.refreshWorkEntries,
  );
  const workspace = useCoworkWorkspaceIdentity(activeChatProjectId);
  const workspaceLabelId = useId();
  const activeProjectReachable = useCoworkProjectReachable(activeChatProjectId);
  const activeScopeKey =
    activeWorkEntryId === null
      ? null
      : `${activeChatProjectId}/${activeWorkEntryId}`;
  const activeLoadFailure = useChatStore((s) => {
    if (activeScopeKey === null) return null;
    const sync = s.chatStateSync[activeScopeKey];
    if (sync?.phase !== 'refresh_error') return null;
    if ((s.worktreeChats[activeScopeKey]?.tabs.length ?? 0) > 0) return null;
    return sync.reason ?? '';
  });
  const activeEntryLoading = useStandaloneChatStore(
    selectActiveWorkEntryLoading,
  );
  const retryChatStateRefresh = useChatStore((s) => s.retryChatStateRefresh);
  useEffect(() => {
    ensureCloudScopeLifecycle();
  }, []);
  const wasReachableRef = useRef(activeProjectReachable);
  useEffect(() => {
    const reconnected = activeProjectReachable && !wasReachableRef.current;
    wasReachableRef.current = activeProjectReachable;
    if (
      reconnected &&
      activeWorkEntryId !== null &&
      shouldReassertRetainedCoworkEntryOnPageMount(
        useChatStore.getState().selectedWorktree,
      )
    ) {
      useChatStore
        .getState()
        .selectWorktree(activeChatProjectId, activeWorkEntryId);
    }
  }, [activeProjectReachable, activeChatProjectId, activeWorkEntryId]);

  const coveredByPage = useSyncExternalStore(
    subscribeMainContentCover,
    isMainContentCovered,
  );
  const activeEntryActiveTabId = useWorktreeChatRenderState(
    activeWorkEntryId ? `${activeChatProjectId}/${activeWorkEntryId}` : null,
    (chatState) => (activeWorkEntryId ? chatState?.activeTabId : undefined),
  );
  const activeEntryActiveTabHidden = useChatStore(
    (s) =>
      activeEntryActiveTabId !== undefined &&
      s.hiddenChatTabIds.has(activeEntryActiveTabId),
  );
  const coveredBySettings = useNavigationStore((s) => s.settingsOpen);
  const markTargetRead = useChatStore((s) => s.markTargetRead);
  useEffect(() => {
    if (coveredByPage || coveredBySettings) return;
    const target = {
      projectId: activeChatProjectId,
      workEntryId: activeWorkEntryId,
      tabId: activeEntryActiveTabId,
      activeTabHidden: activeEntryActiveTabHidden,
      archiveOverlayChatId,
    };
    if (!shouldAcknowledgeCoworkTarget(target)) {
      return;
    }
    markTargetRead(target.projectId, target.workEntryId, {
      tabId: target.tabId,
    });
  }, [
    activeChatProjectId,
    activeWorkEntryId,
    activeEntryActiveTabId,
    activeEntryActiveTabHidden,
    archiveOverlayChatId,
    coveredByPage,
    coveredBySettings,
    markTargetRead,
  ]);

  const initialized = useStandaloneChatStore((s) => s.initialized);
  const chatProjectsLoaded = useStandaloneChatStore(
    (s) => s.chatProjectsLoaded,
  );
  const chatProjectCount = useStandaloneChatStore((s) => s.chatProjects.length);
  const activeProjectListed = useStandaloneChatStore((s) =>
    s.chatProjects.some((project) => project.id === s.activeChatProjectId),
  );
  const workEntries = useStandaloneChatStore((s) => s.workEntries);
  const legacyArchivedChats = useStandaloneChatStore(
    (s) => s.legacyArchivedByProject[s.activeChatProjectId],
  );
  const loadLegacyArchivedChats = useStandaloneChatStore(
    (s) => s.loadLegacyArchivedChats,
  );
  const archivedChats = useChatStore((s) => s.archivedChats);
  const loadArchivedChats = useChatStore((s) => s.loadArchivedChats);
  const { archiveActivityLoaded, hasChatActivity } = useMemo(
    () =>
      getCoworkActivityStatus({
        projectId: activeChatProjectId,
        workEntries,
        legacyArchivedChats,
        archivedChats,
      }),
    [activeChatProjectId, archivedChats, legacyArchivedChats, workEntries],
  );
  useEffect(() => {
    if (!initialized || !activeChatProjectId) return;
    if (hasChatActivity) return;
    if (legacyArchivedChats === undefined) {
      void loadLegacyArchivedChats(activeChatProjectId).catch(() => {});
      return;
    }

    let cancelled = false;
    const projectId = activeChatProjectId;
    void sweepCoworkArchives({
      entries: workEntries.map((entry) => ({
        id: entry.id,
        key: `${projectId}/${entry.id}`,
      })),
      read: (entryId) => loadArchivedChats(projectId, entryId),
      known: (key) =>
        Object.prototype.hasOwnProperty.call(
          useChatStore.getState().archivedChats,
          key,
        ),
      cancelled: () => cancelled,
      ready: whenNoWorkEntryLoads,
    });
    return (): void => {
      cancelled = true;
    };
  }, [
    activeChatProjectId,
    hasChatActivity,
    initialized,
    legacyArchivedChats,
    loadArchivedChats,
    loadLegacyArchivedChats,
    workEntries,
  ]);
  const coldStartDismissed = useStandaloneChatStore(
    (s) => s.coldStartDismissed,
  );
  const startNewChat = useStandaloneChatStore((s) => s.startNewChat);
  const dismissColdStart = useStandaloneChatStore((s) => s.dismissColdStart);
  const activeDraftPresent = useChatStore(
    (state) =>
      activeEntryActiveTabId !== undefined &&
      draftHasContent(state.tabDrafts[activeEntryActiveTabId] ?? []),
  );
  const isColdStart =
    !coldStartDismissed &&
    !activeDraftPresent &&
    initialized &&
    chatProjectsLoaded &&
    archiveActivityLoaded &&
    activeProjectListed &&
    chatProjectCount <= 1 &&
    !hasChatActivity;

  const handleColdStartNewChat = useCallback((): void => {
    dismissColdStart();
    void startNewChat();
  }, [dismissColdStart, startNewChat]);

  const handleTabStripNewChat = useCallback(
    (groupId: string): void => {
      void startNewChat().then(() => {
        const projectId = useStandaloneChatStore.getState().activeChatProjectId;
        const entryId = useStandaloneChatStore.getState().activeWorkEntryId;
        if (entryId === null) return;
        placeActiveStandaloneChatInGroup(`${projectId}/${entryId}`, groupId);
      });
    },
    [startNewChat],
  );

  const settingsOpen = useNavigationStore((s) => s.settingsOpen);
  const archiveOverlayOpen = useCoworkArchiveOverlayOpen('cowork');
  const gridVisible = !settingsOpen && !archiveOverlayOpen;
  const hostState = useMemo<PanelHostState>(
    () => ({ viewModeReady: true, visible: gridVisible }),
    [gridVisible],
  );

  const previousWorktreeRef = useRef<WorktreeSelection | null>(null);

  useEffect(() => {
    const current = useChatStore.getState().selectedWorktree;
    if (current && !isCoworkChatTarget(current.projectId)) {
      previousWorktreeRef.current = current;
    } else {
      const tracked =
        useChatStore.getState().selectedWorktreeBeforeStandaloneChat;
      const projectsState = useProjectsStore.getState();
      if (
        tracked &&
        canNavigateToWorktreeFromSidebarItems(
          projectsState.projects,
          tracked.projectId,
          tracked.worktreeId,
          projectsState.hasHydratedProjects,
        )
      ) {
        previousWorktreeRef.current = tracked;
      }
    }

    let cancelled = false;
    void (async (): Promise<void> => {
      try {
        await initialize();
      } catch (error) {
        reportClientAppError(error, { source: 'standalone-chat-initialize' });
        reportRendererConsoleError('Standalone chat initialize failed', {
          error,
        });
        return;
      }
      if (cancelled) return;
      const standaloneState = useStandaloneChatStore.getState();
      if (
        standaloneState.activeWorkEntryId !== null &&
        shouldReassertRetainedCoworkEntryOnPageMount(
          useChatStore.getState().selectedWorktree,
        )
      ) {
        useChatStore
          .getState()
          .selectWorktree(
            standaloneState.activeChatProjectId,
            standaloneState.activeWorkEntryId,
          );
      }
    })();

    return (): void => {
      cancelled = true;
      const currentSelection = useChatStore.getState().selectedWorktree;
      if (
        !shouldRestorePreviousWorktreeAfterCoworkPageUnmount(currentSelection)
      ) {
        return;
      }
      if (useChatStore.getState().pairedChatSelection !== null) return;
      const prev = previousWorktreeRef.current;
      if (
        prev &&
        selectionBelongsToContext(
          prev,
          useProjectsStore.getState().projects,
          getSidebarScopingContext(),
        )
      ) {
        useChatStore.getState().selectWorktree(prev.projectId, prev.worktreeId);
      } else {
        useChatStore.getState().deselectWorktree();
      }
    };
  }, [initialize]);

  const lastEventRefreshAtRef = useRef(0);
  useEffect(() => {
    const unsubscribe = subscribeToChatEvents((event) => {
      if (event.projectId !== activeChatProjectId) {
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
      void refreshWorkEntries(activeChatProjectId).catch(() => {});
    });
    return unsubscribe;
  }, [activeChatProjectId, refreshWorkEntries]);

  if (isColdStart && !archiveOverlayOpen) {
    return (
      <section className="flex h-full" data-testid="page-chat">
        <StandaloneColdStartEmptyState onNewChat={handleColdStartNewChat} />
      </section>
    );
  }

  const loadError =
    activeLoadFailure !== null && activeWorkEntryId !== null ? (
      <div className="p-4" data-testid="standalone-chat-load-error">
        <Notice
          errorSource="standalone-chat-page-load-heading"
          intent="destructive"
          title={CHAT_STATE_LOAD_ERROR_HEADING}
          actions={
            <>
              <WorkspaceActionsPopover
                key={activeScopeKey}
                worktreeId={activeWorkEntryId}
              />
              {activeLoadFailure === '' ? null : (
                <CopyDetailsButton
                  details={activeLoadFailure}
                  data-testid="standalone-chat-load-copy-details"
                />
              )}
              <NoticeButton
                variant="primary"
                data-testid="standalone-chat-load-retry"
                onClick={(): void => {
                  retryChatStateRefresh(activeChatProjectId, activeWorkEntryId);
                }}
              >
                {CHAT_STATE_REFRESH_RETRY_LABEL}
              </NoticeButton>
            </>
          }
        >
          {null}
        </Notice>
      </div>
    ) : null;
  const ready =
    initialized &&
    chatProjectsLoaded &&
    activeChatProjectId !== '' &&
    !activeEntryLoading;

  return (
    <section
      className="flex h-full flex-col"
      data-testid="page-chat"
      aria-labelledby={workspaceLabelId}
    >
      <span
        className={`sr-only ${POSTHOG_REPLAY_MASK_CLASS}`}
        id={workspaceLabelId}
      >
        {workspace?.name}
      </span>
      <Surface
        data-worktree-grid={
          !archiveOverlayOpen &&
          activeProjectReachable &&
          activeLoadFailure === null
            ? ''
            : undefined
        }
        as="section"
        variant="workspace-panel"
        className="relative flex min-w-0 flex-1 flex-col overflow-hidden"
      >
        {(!activeProjectReachable ||
          activeLoadFailure !== null ||
          orgDefaultChatsError?.projectId === activeChatProjectId) && (
          <PageTitlebar />
        )}
        {orgDefaultChatsError?.projectId === activeChatProjectId && (
          <div className="px-4 pt-4">
            <DesktopErrorBanner
              errorSource="org-default-chats-provision-error"
              displayErrorCode="external.service_unavailable"
              className=""
              error={orgDefaultChatsError.message}
              testId="org-default-chats-provision-error"
              primaryAction={
                <NoticeButton
                  variant="primary"
                  data-testid="org-default-chats-provision-retry"
                  onClick={(): void => {
                    void createWorkEntryInProject(activeChatProjectId).catch(
                      () => undefined,
                    );
                  }}
                >
                  Try again
                </NoticeButton>
              }
            />
          </div>
        )}
        {!activeProjectReachable ? (
          <div className="p-4" data-testid="standalone-chat-offline">
            <Notice intent="neutral">Cloud chats are offline.</Notice>
          </div>
        ) : activeWorkEntryId !== null && (loadError !== null || ready) ? (
          <CoworkPanelGrid
            identity={workspace}
            loadError={loadError}
            projectId={activeChatProjectId}
            worktreeId={activeWorkEntryId}
            hostState={hostState}
            includeAuxWindowContent={false}
            onNewChatTab={handleTabStripNewChat}
            loadingLabel={CHATS_LOADING_LABEL}
          />
        ) : (
          <PanelGridLoadingCard
            testId="standalone-chat-loading"
            label={CHATS_LOADING_LABEL}
          />
        )}
        <CoworkArchiveOverlay />
      </Surface>
    </section>
  );
}
