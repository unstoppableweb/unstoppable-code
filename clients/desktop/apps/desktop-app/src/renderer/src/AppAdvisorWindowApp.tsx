import { ArchiveScheduleWarningHost } from '@/components/chat/ArchiveScheduleWarningHost';
import { BotEmptyStateProvider } from '@/components/bots/DesktopBotEmptyState';
import { initializeDelegationActivityStore } from '@/stores/delegationActivityStore';
import { initializeLiveBackgroundTaskStore } from '@/stores/liveBackgroundTaskStore';
import { Surface } from '@canopy/ui-shared/components';
import { MutedUserBubblesContext } from '@/components/chat/muted-user-bubbles-context';
import { DesktopProviderSignInHost } from '@/components/auth/DesktopProviderSignInHost';
import { ResumeQueueModal } from '@/components/usage-limit/ResumeQueueModal';
import { AppAdvisorWindowRuntimeBridge } from '@/components/app-advisor/AppAdvisorRuntimeBridge';
import {
  AppAdvisorWindowSettings,
  type BotSettingsFocusRequest,
} from '@/components/app-advisor/AppAdvisorWindowSettings';
import { AppAdvisorWorkspaceSurface } from '@/components/app-advisor/AppAdvisorWorkspaceSurface';
import { startAppAdvisorNewEntry } from '@/components/app-advisor/appAdvisorNewEntry';
import { OverlayLayerSlot } from '@/components/overlay-layer/OverlayLayerSlot';
import { ChatShareHost } from '@/components/share/ChatShareHost';
import { DesktopResourceContextProvider } from '@/components/DesktopResourceContextProvider';
import { ActionFailureCards } from '@/components/shared/ActionFailureCards';
import { ToastContainer } from '@/components/shared/ToastContainer';
import {
  selectArchivedOverviewWorkspaceForSurface,
  selectArchivedViewerForSurface,
} from '@/components/standalone-chat/coworkArchiveOverlayState';
import { UsageLimitResumeModal } from '@/components/usage-limit/UsageLimitResumeModal';
import { useAutoArchiveNotifications } from '@/hooks/useAutoArchiveNotifications';
import { useBillingLaneRuntimeSync } from '@/hooks/useBillingLaneRuntimeSync';
import { useDesktopBillingReadinessSync } from '@/hooks/useDesktopBillingReadiness';
import { useChatEventSubscriptions } from '@/hooks/useChatEventSubscriptions';
import { usePipelineRunsBridge } from '@/hooks/usePipelineRunsBridge';
import { appAdvisorWindowSenderOpener } from '@/lib/agent-sent-sender-opener';
import { APP_ADVISOR_AI_CREDITS_SCOPE } from '@/lib/aiCreditsScope';
import { requestBrowserUrlFocus } from '@/lib/browserUrlFocus';
import { installChatDraftInbox } from '@/lib/chatDraftInbox';
import {
  flushChatInterest,
  getChatInterest,
  subscribeChatInterest,
  useChatInterestDeclaration,
} from '@/lib/chat-interest';
import { requestChatPanelReveal } from '@/lib/chatPanelReveal';
import {
  hasCloseableTabForShortcut,
  runCloseTabShortcut,
} from '@/lib/closeTabShortcut';
import {
  resolveFallbackFindTarget,
  runFindShortcut,
  type FindTarget,
} from '@/lib/find/findShortcut';
import {
  isBrowserHistoryShortcutEvent,
  isBrowserSurfaceTarget,
  isEditableTarget,
  isHistoryChordClaimed,
  isShortcutEvent,
  isTerminalTarget,
} from '@/lib/keyboardShortcuts';
import { runDockedAppAdvisorBackChord } from '@/lib/appAdvisorDockBackChord';
import { getActivePanel, runNewTabShortcut } from '@/lib/newTabShortcut';
import {
  matchesPanelShortcutBinding,
  PANEL_SHORTCUT_BINDINGS,
  runPanelCommand,
} from '@/lib/panels/commands';
import { DEFAULT_CHAT_GROUP_ID } from '@/lib/panels/panel-group-ids';
import {
  botStripShowsOnlyPrimary,
  closeBotConversationTab,
  isBotConversationBusy,
  isBotConversationStripShown,
  startBotChatBesidePrimary,
} from '@/components/bots/useBotStripConversations';
import {
  refreshInAppNotificationPrefs,
  refreshOsNotificationPrefs,
} from '@/lib/osNotifications';
import { openShownBotWork } from '@/lib/bots/open-bot-work';
import { openSubagentChatPanel } from '@/lib/panels/subagent-panel-open';
import { useRendererDiagnostics } from '@/lib/renderer-diagnostics';
import { applyDisplayPreferences } from '@/lib/theme';
import { useInAppNotificationPlacement } from '@/lib/useInAppNotificationPlacement';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import { selectBotWorkDialog } from '@/stores/botWorkPanelStore';
import {
  ensureArchivedContainersSubscription,
  useArchivedContainersStore,
} from '@/stores/archivedContainersStore';
import { ensureBrowserEventSubscription } from '@/stores/browserEventSubscription';
import { useBrowserStore } from '@/stores/browserStore';
import { invalidateApprovalDefaults } from '@/stores/chat/approval-defaults';
import {
  useStaleChatCatchUp,
  type StaleChatCatchUpHost,
} from '@/stores/chat/stale-catch-up';
import {
  initializeClaudeTerminalChatSync,
  useChatStore,
} from '@/stores/chatStore';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { followWorkspaceContext } from '@/lib/followWorkspaceContext';
import { useNavigationStore } from '@/stores/navigationStore';
import {
  getPanelLayoutViewModel,
  makeWorktreePanelKey,
} from '@/stores/panelLayoutStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { applyAppAdvisorBodyLayout } from '@/lib/appAdvisorBodyLayout';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/desktop-shared/types';
import type { BotId } from '@canopy/protocol/chat-targets';
import { BotsSnapshotProvider } from '@canopy/app-state/bots';
import { DesktopBotModeReviewHost } from './components/bots/DesktopBotModeReviewHost';
import { activeBotProjectId } from '@/lib/bots/active-bot';
import { useSeenBotChatRead } from '@/lib/bots/shown-bot-read';
import { installOrchestratorPrimaryReads } from '@/lib/bots/orchestrator-primary';
import type { BotsSnapshot } from '@canopy/app-core';
import { ipcCanopyClient } from '@/client/ipc-canopy-client';
import { startBotRendererCommands } from '@/components/app-advisor/botRendererStart';
import { sendQuickPrompt } from '@/components/app-advisor/sendQuickPrompt';
import { BotWriteAdmissionSync } from '@/components/app-advisor/BotWriteAdmissionSync';
import { BotChatNamesSync } from '@/components/bots/BotChatNamesSync';
import { SurfaceFindHost } from '@canopy/ui-app/find';
import {
  AgentSentSenderOpenerProvider,
  getInAppNotificationContainerClasses,
} from '@canopy/ui-shared';
import { ClientBotIdentityDirectoryProvider } from '@canopy/ui-app/bot-identity';
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
} from 'react';
import { useCloudConnectGateStore } from '@/stores/cloudConnectGateStore';

installOrchestratorPrimaryReads({
  listBots: (): Promise<BotsSnapshot> =>
    ipcCanopyClient.bots?.list() ?? Promise.resolve({ status: 'unavailable' }),
  readChatTabIds: async (scope): Promise<readonly string[]> =>
    (await window.api.chat.getState(scope)).tabsFile.tabs.map((tab) => tab.id),
});

const CloudConnectGate = lazy(() =>
  import('@/components/shared/CloudConnectGate').then((m) => ({
    default: m.CloudConnectGate,
  })),
);

function activeChatTabId(
  projectId: string,
  entryId: string,
  panelId: string,
): string | undefined {
  const viewModel = getPanelLayoutViewModel(
    makeWorktreePanelKey(projectId, entryId),
  );
  for (const group of viewModel?.groups ?? [])
    for (const tab of group.tabs)
      if (tab.panelId === panelId)
        return tab.kind === 'chat' ? tab.instance?.chatTabId : undefined;
  return undefined;
}

function CloudConnectGateHost(): JSX.Element | null {
  const asked = useCloudConnectGateStore((s) => s.pending !== null);
  return asked ? (
    <Suspense fallback={null}>
      <CloudConnectGate />
    </Suspense>
  ) : null;
}

const staleChatCatchUpHost: StaleChatCatchUpHost = {
  current: getChatInterest,
  subscribe: subscribeChatInterest,
  flush: flushChatInterest,
};

function getActiveBrowserId(entryId: string): string | null {
  const bucket =
    useBrowserStore.getState().worktrees[`${activeBotProjectId()}/${entryId}`];
  return bucket?.activeBrowserId ?? null;
}

function resolveAppAdvisorFindFallback(): FindTarget | null {
  const standalone = useStandaloneChatStore.getState();
  const entryId =
    standalone.activeChatProjectId === activeBotProjectId() &&
    useAppAdvisorStore.getState().layout !== 'floating'
      ? standalone.activeWorkEntryId
      : null;
  const activeGroupId =
    entryId === null
      ? null
      : (getPanelLayoutViewModel(
          makeWorktreePanelKey(activeBotProjectId(), entryId),
        )?.activeGroupId ?? null);
  return resolveFallbackFindTarget(document, activeGroupId);
}

export function AppAdvisorWindowApp(): JSX.Element {
  const [settings, setSettings] = useState<{
    readonly botId?: BotId;
    readonly focus?: BotSettingsFocusRequest;
  } | null>(null);
  const openSettings = useCallback((): void => setSettings({}), []);
  const focusRequests = useRef(0);

  const layout = useAppAdvisorStore((s) => s.layout);
  const floating = layout === 'floating';
  const docked = layout === 'docked';
  useLayoutEffect(() => {
    applyAppAdvisorBodyLayout(layout);
  }, [layout]);
  const notificationPlacement = useInAppNotificationPlacement();

  useChatEventSubscriptions();
  useChatInterestDeclaration('app-advisor');
  useStaleChatCatchUp(staleChatCatchUpHost);
  useRendererDiagnostics();
  useAutoArchiveNotifications();
  usePipelineRunsBridge({ trackGlobalStatus: false });

  useBillingLaneRuntimeSync(APP_ADVISOR_AI_CREDITS_SCOPE);
  useDesktopBillingReadinessSync();

  useEffect(() => {
    void useAppAdvisorStore.getState().hydrateForNavigation();
  }, []);
  useSeenBotChatRead();
  useEffect(() => installChatDraftInbox(), []);

  useEffect(() => {
    const dispose = initializeClaudeTerminalChatSync();
    return dispose;
  }, []);
  useEffect(() => {
    const disposeActivity = initializeDelegationActivityStore();
    const disposeLiveBackgroundTasks = initializeLiveBackgroundTaskStore();
    return (): void => {
      disposeLiveBackgroundTasks();
      disposeActivity();
    };
  }, []);

  useEffect(() => useFeatureFlagsStore.getState().follow(), []);

  useEffect(() => followWorkspaceContext(), []);

  useEffect(() => {
    ensureArchivedContainersSubscription();
  }, []);

  useEffect(() => {
    ensureBrowserEventSubscription();
  }, []);

  useLayoutEffect(() => {
    void window.api.loadPreferences().then((prefs) => {
      applyDisplayPreferences(prefs);
      refreshInAppNotificationPrefs(prefs.inAppNotifications);
      refreshOsNotificationPrefs(prefs.osNotifications);
      useBrowserStore
        .getState()
        .setLocalServersOnly(prefs.inAppBrowserLocalServersOnly === true);
      useBrowserStore
        .getState()
        .setOpenAppLinksInBuiltInBrowser(
          prefs.openAppLinksInBuiltInBrowser === true,
        );
      useBrowserStore.getState().applySearchPreferences(prefs);
      useChatStore.getState().applyDeferredToolsDefaults(prefs);
      useChatStore.getState().applyModelDefaults(prefs);
      useAppAdvisorStore.getState().applyPreferences(prefs);
      useStandaloneChatStore.getState().applyScopedPreferences(prefs);
    });
    return window.api.onPreferencesSynced((prefs) => {
      refreshInAppNotificationPrefs(prefs.inAppNotifications);
      refreshOsNotificationPrefs(prefs.osNotifications);
      applyDisplayPreferences(prefs);
      invalidateApprovalDefaults();
      useChatStore.setState({ approvalDefaultsCache: {} });
      useBrowserStore
        .getState()
        .setLocalServersOnly(prefs.inAppBrowserLocalServersOnly === true);
      useBrowserStore
        .getState()
        .setOpenAppLinksInBuiltInBrowser(
          prefs.openAppLinksInBuiltInBrowser === true,
        );
      useBrowserStore.getState().applySearchPreferences(prefs);
      useChatStore.getState().applyDeferredToolsDefaults(prefs);
      useChatStore.getState().applyModelDefaults(prefs);
      useAppAdvisorStore.getState().applyPreferences(prefs);
      useStandaloneChatStore.getState().applyScopedPreferences(prefs);
    });
  }, []);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent): void {
      if (isTerminalTarget(event.target)) {
        if (isShortcutEvent(event, 'f')) {
          runFindShortcut(event, () => null);
          return;
        }
        if (event.ctrlKey && !event.metaKey) return;
      }

      if (runFindShortcut(event, resolveAppAdvisorFindFallback)) {
        return;
      }

      if (isShortcutEvent(event, 'w')) {
        event.preventDefault();
        const standalone = useStandaloneChatStore.getState();
        const entryId =
          standalone.activeChatProjectId === activeBotProjectId()
            ? standalone.activeWorkEntryId
            : null;
        const archived = useArchivedContainersStore.getState();
        const archiveOverlayOpen =
          standalone.archiveOverlayChatId !== null ||
          selectArchivedViewerForSurface(
            archived.viewer,
            'app-advisor',
            activeBotProjectId(),
          ) !== null ||
          selectArchivedOverviewWorkspaceForSurface(
            archived.overview,
            'app-advisor',
            activeBotProjectId(),
          ) !== null;
        if (
          entryId !== null &&
          !archiveOverlayOpen &&
          useAppAdvisorStore.getState().layout !== 'floating'
        ) {
          const target = {
            projectId: activeBotProjectId(),
            worktreeId: entryId,
          };
          const chats =
            useChatStore.getState().worktreeChats[
              `${target.projectId}/${entryId}`
            ];
          const activePanel = getActivePanel(
            makeWorktreePanelKey(target.projectId, entryId),
          );
          const focusedChatId =
            isBotConversationStripShown() &&
            activePanel?.kind === 'chat' &&
            activePanel.groupId === DEFAULT_CHAT_GROUP_ID
              ? activeChatTabId(target.projectId, entryId, activePanel.panelId)
              : undefined;
          if (focusedChatId !== undefined) {
            const focused = chats?.tabs.find((tab) => tab.id === focusedChatId);
            if (focused === undefined) return;
            if (focused.role === 'primary') {
              if (botStripShowsOnlyPrimary(target.projectId, entryId))
                useAppAdvisorStore.getState().closeDialog();
              return;
            }
            if (!isBotConversationBusy(target.projectId, focusedChatId)) {
              void closeBotConversationTab(target.projectId, focusedChatId);
              return;
            }
          }
          if (hasCloseableTabForShortcut(target)) {
            runCloseTabShortcut(target);
            return;
          }
        }
        useAppAdvisorStore.getState().closeDialog();
        return;
      }
      if (isShortcutEvent(event, 't')) {
        event.preventDefault();
        const standalone = useStandaloneChatStore.getState();
        if (standalone.activeChatProjectId !== activeBotProjectId()) {
          return;
        }
        const entryId = standalone.activeWorkEntryId;
        if (entryId === null) {
          void standalone.createWorkEntry();
          return;
        }
        if (useAppAdvisorStore.getState().layout === 'floating') {
          void standalone.startNewChat();
          return;
        }
        runNewTabShortcut({
          projectId: activeBotProjectId(),
          worktreeId: entryId,
          target: event.target,
          createChatTab: (): void => {
            if (isBotConversationStripShown()) {
              void startBotChatBesidePrimary();
              return;
            }
            void useStandaloneChatStore.getState().startNewChat();
          },
        });
        return;
      }

      if (runDockedAppAdvisorBackChord(event)) {
        return;
      }

      const standalone = useStandaloneChatStore.getState();
      if (standalone.activeChatProjectId !== activeBotProjectId()) {
        return;
      }
      const entryId = standalone.activeWorkEntryId;
      if (entryId === null) {
        return;
      }

      if (
        useAppAdvisorStore.getState().layout !== 'floating' &&
        !isEditableTarget(event.target) &&
        PANEL_SHORTCUT_BINDINGS.some(
          (binding) =>
            binding.id === 'panel-toggle-maximize' &&
            matchesPanelShortcutBinding(event, binding),
        )
      ) {
        event.preventDefault();
        runPanelCommand(
          'panel-toggle-maximize',
          makeWorktreePanelKey(activeBotProjectId(), entryId),
        );
        return;
      }

      if (isShortcutEvent(event, 'l') && isBrowserSurfaceTarget(event.target)) {
        const browserId = getActiveBrowserId(entryId);
        if (browserId !== null) {
          event.preventDefault();
          requestBrowserUrlFocus(browserId);
        }
        return;
      }

      const isBrowserBackChord = isBrowserHistoryShortcutEvent(
        event,
        'ArrowLeft',
      );
      const isBrowserForwardChord = isBrowserHistoryShortcutEvent(
        event,
        'ArrowRight',
      );
      if (
        (isBrowserBackChord || isBrowserForwardChord) &&
        isBrowserSurfaceTarget(event.target) &&
        !isHistoryChordClaimed(event)
      ) {
        const browserId = getActiveBrowserId(entryId);
        if (browserId !== null) {
          event.preventDefault();
          const browserStore = useBrowserStore.getState();
          void (
            isBrowserBackChord
              ? window.api.browser.back({ browserId })
              : window.api.browser.forward({ browserId })
          )
            .then((snapshot) => {
              browserStore.applySnapshot(snapshot);
            })
            .catch(() => {});
        }
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return (): void => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, []);

  useEffect(() => {
    void window.api.appAdvisor.getWindowState().then((state) => {
      useAppAdvisorStore.getState().syncWindowState(state);
    });
    const off = window.api.appAdvisor.onWindowStateChanged((state) => {
      useAppAdvisorStore.getState().syncWindowState(state);
    });
    return off;
  }, []);

  useEffect(() => {
    return startBotRendererCommands(async (command): Promise<void> => {
      if (command.type === 'select_chat') {
        const selected = await useStandaloneChatStore
          .getState()
          .selectChat(command.chatId);
        if (!selected) return;
        selectBotWorkDialog(null);
        const { activeWorkEntryId: entryId, activeChatProjectId: projectId } =
          useStandaloneChatStore.getState();
        if (entryId !== null) {
          if (command.delegationId !== undefined) {
            const opened = await openSubagentChatPanel(
              { projectId, worktreeId: entryId },
              {
                rootChatId: command.chatId,
                subagentId: command.delegationId,
                subagentKind: 'managed',
                title: '',
              },
            );
            if (opened.status !== 'placed' && opened.status !== 'revealed') {
              requestChatPanelReveal(projectId, entryId, command.chatId);
            }
          } else {
            requestChatPanelReveal(projectId, entryId, command.chatId);
          }
        }
        if (command.userMessageId) {
          useNavigationStore.getState().openChatTurn({
            projectId,
            chatId: command.chatId,
            userMessageId: command.userMessageId,
          });
        }
        return;
      }
      if (command.type === 'select_entry') {
        const selected = await useStandaloneChatStore
          .getState()
          .selectWorkEntry(command.entryId);
        if (selected) selectBotWorkDialog(null);
        useArchivedContainersStore.getState().closeViewer();
        return;
      }
      if (command.type === 'open_archived_container') {
        selectBotWorkDialog(null);
        useStandaloneChatStore.getState().closeArchiveOverlay();
        useArchivedContainersStore
          .getState()
          .openViewer(APP_ADVISOR_PROJECT_ID, command.containerId, {
            ...(command.tab !== undefined ? { tab: command.tab } : {}),
            ...(command.chatId !== undefined ? { chatId: command.chatId } : {}),
            ...(command.planId !== undefined ? { planId: command.planId } : {}),
          });
        return;
      }
      if (command.type === 'open_archived_overview') {
        selectBotWorkDialog(null);
        const standalone = useStandaloneChatStore.getState();
        const projectId =
          standalone.scopedWorkspaceId ?? APP_ADVISOR_PROJECT_ID;
        standalone.closeArchiveOverlay();
        const archivedStore = useArchivedContainersStore.getState();
        archivedStore.closeViewer();
        archivedStore.openOverview(projectId);
        let confirmationOpened = false;
        if (command.openEmptyTrashConfirmation === true) {
          await archivedStore.loadForWorkspace(projectId, {
            trailing: true,
            strict: true,
          });
          const refreshedArchiveState = useArchivedContainersStore.getState();
          const hasDeletedItems = (
            refreshedArchiveState.byWorkspace[projectId] ?? []
          ).some((entry) => entry.lockedAt === undefined);
          if (refreshedArchiveState.emptyTrashRun === null && hasDeletedItems) {
            useArchivedContainersStore
              .getState()
              .requestEmptyTrashConfirmation(projectId);
            confirmationOpened = true;
          }
        }
        if (command.requestId !== undefined) {
          useArchivedContainersStore.getState().recordArchivedOverviewRequest({
            requestId: command.requestId,
            confirmationOpened,
          });
        }
        return;
      }
      if (command.type === 'archive_entry') {
        await useStandaloneChatStore
          .getState()
          .deleteWorkEntry(command.entryId, APP_ADVISOR_PROJECT_ID, {
            lockAfterArchive: true,
          });
        return;
      }
      if (command.type === 'new_entry') {
        selectBotWorkDialog(null);
        await startAppAdvisorNewEntry();
        return;
      }
      if (command.type === 'open_settings') {
        setSettings({
          ...(command.botId === undefined ? {} : { botId: command.botId }),
          ...(command.focus === undefined
            ? {}
            : {
                focus: {
                  control: command.focus,
                  request: (focusRequests.current += 1),
                },
              }),
        });
        return;
      }
      if (command.type === 'open_bot_work') {
        openShownBotWork(command);
        return;
      }
      if (command.type === 'focus_composer') {
        requestAnimationFrame(() => {
          document.dispatchEvent(new CustomEvent('canopy:focus-chat-input'));
        });
        return;
      }
      if (command.type === 'send_quick_prompt') {
        await sendQuickPrompt(command);
        return;
      }
    }, ipcCanopyClient.bots);
  }, []);

  return (
    <DesktopResourceContextProvider>
      <Surface
        variant={floating || docked ? 'section' : 'app-pane'}
        extent="viewport"
        className="flex w-screen flex-col overflow-hidden"
      >
        <AppAdvisorWindowRuntimeBridge />
        <ArchiveScheduleWarningHost />
        <MutedUserBubblesContext.Provider value={!docked}>
          <AgentSentSenderOpenerProvider opener={appAdvisorWindowSenderOpener}>
            <ClientBotIdentityDirectoryProvider>
              <BotChatNamesSync />
              <BotsSnapshotProvider>
                <BotWriteAdmissionSync />
                <BotEmptyStateProvider onOpenSettings={openSettings}>
                  <AppAdvisorWorkspaceSurface
                    settingsModalOpen={settings !== null}
                    onOpenSettings={openSettings}
                  />
                </BotEmptyStateProvider>
                {settings !== null && (
                  <AppAdvisorWindowSettings
                    {...settings}
                    onClose={(): void => setSettings(null)}
                  />
                )}
                <DesktopBotModeReviewHost />
              </BotsSnapshotProvider>
            </ClientBotIdentityDirectoryProvider>
          </AgentSentSenderOpenerProvider>
        </MutedUserBubblesContext.Provider>
        <UsageLimitResumeModal />
        <SurfaceFindHost />
        <ActionFailureCards />
        <div
          className={`electron-no-drag ${getInAppNotificationContainerClasses(
            notificationPlacement,
            {
              clearHeader: true,
            },
          )}`}
          data-canopy-browser-native-overlay="false"
        >
          <OverlayLayerSlot
            slot="notifications"
            placement={notificationPlacement}
          >
            <ToastContainer placement={notificationPlacement} />
          </OverlayLayerSlot>
        </div>
        <ResumeQueueModal />
        <DesktopProviderSignInHost />
        <CloudConnectGateHost />
        <ChatShareHost hostWindow="orchestrator" />
      </Surface>
    </DesktopResourceContextProvider>
  );
}
