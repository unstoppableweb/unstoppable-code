import { ArchiveScheduleWarningHost } from '@/components/chat/ArchiveScheduleWarningHost';
import { BotEmptyStateProvider } from '@/components/bots/DesktopBotEmptyState';
import type { BotEmptyStateTab } from '@canopy/ui-app/bots';
import { initializeDelegationActivityStore } from '@/stores/delegationActivityStore';
import { initializeLiveBackgroundTaskStore } from '@/stores/liveBackgroundTaskStore';
import { Surface } from '@canopy/ui-shared/components';
import { MutedUserBubblesContext } from '@/components/chat/muted-user-bubbles-context';
import { DesktopProviderSignInHost } from '@/components/auth/DesktopProviderSignInHost';
import { ResumeQueueModal } from '@/components/usage-limit/ResumeQueueModal';
/**
 * Root renderer mounted inside the standalone App Advisor `BrowserWindow`
 * (mounted by `app-advisor-entry.tsx`, the `app-advisor.html` page).
 *
 * Layout: the full cowork-style App Advisor workspace —
 * {@link AppAdvisorWorkspaceSurface} (collapsible nav + top bar + panel grid
 * + archive overlay + ask-user dock) with the in-popout
 * {@link AppAdvisorWindowSettings}. None of the main window's shell —
 * sidebar, pages, settings overlay, command palette, portal modal — is
 * mounted here.
 *
 * Chat state: entry-keyed `(app-advisor, <workEntryId>)` chats owned by the
 * standard chat store; the standalone chat store runs in SCOPED mode
 * (`initializeScoped('app-advisor')`) so it never lists projects or writes
 * main-window MRU preferences.
 *
 * Theme/UI-scale loading: this renderer reads preferences once on mount and
 * applies them, then stays in immediate lockstep with the main window by
 * subscribing to the cross-window `preferences:synced` broadcast the main
 * process emits on every save (`onPreferencesSynced`). The same-renderer
 * `canopy:preferences-updated` browser event is NOT visible across renderer
 * processes, so it cannot be used here — the IPC broadcast is what keeps the
 * App Advisor window's theme/color-mode/UI-scale updating live instead of only
 * on the next show/reload.
 */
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
  isHistoryChordClaimed,
  isShortcutEvent,
  isTerminalTarget,
} from '@/lib/keyboardShortcuts';
import { runDockedAppAdvisorBackChord } from '@/lib/appAdvisorDockBackChord';
import { getActivePanel, runNewTabShortcut } from '@/lib/newTabShortcut';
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
import { openSubagentChatPanel } from '@/lib/panels/subagent-panel-open';
import { useRendererDiagnostics } from '@/lib/renderer-diagnostics';
import { applyDisplayPreferences } from '@/lib/theme';
import { useInAppNotificationPlacement } from '@/lib/useInAppNotificationPlacement';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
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
import { loadChatMessageListModule } from '@/components/chat/chatMessageListChunk';
import { applyAppAdvisorBodyLayout } from '@/lib/appAdvisorBodyLayout';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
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

// The Orchestrator page lands on the Orchestrator's Primary chat only while
// main lists one and it is in its scope (BOTS-20 slice 2). Both reads stay in
// main; this renderer never creates that chat.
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

/** The chat of a panel in a Work Entry's layout, if it is a chat panel. */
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

/**
 * The window's shared log-in gate, as the main window mounts it (CAN-10689):
 * a log-in asked for here (a Bot's Linear trigger, sharing, AI Credits) opens
 * the same dialog. Loaded only once something asks.
 */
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

/**
 * Cmd/Ctrl+F target when no surface owns the keydown (the composer sits
 * outside its transcript's find marker): the searchable surface in the active
 * Work Entry's active panel group, as in the main window. The chats-only
 * floating panel has no panel grid, so it keeps the document's only surface.
 */
function resolveAppAdvisorFindFallback(): FindTarget | null {
  const standalone = useStandaloneChatStore.getState();
  // The shown Bot only (BOTS-09): this renderer owns its chat scope.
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
  // The open settings: of the Bot a request named, or of the shown Bot.
  const [settings, setSettings] = useState<{
    readonly botId?: BotId;
    readonly focus?: BotSettingsFocusRequest;
    /** The tab a Bot chat's empty state opens (CAN-10615). */
    readonly initialTab?: BotEmptyStateTab;
  } | null>(null);
  const openSettingsAt = useCallback(
    (initialTab: BotEmptyStateTab): void => setSettings({ initialTab }),
    [],
  );
  // Each settings focus ask is new, so the control is focused again.
  const focusRequests = useRef(0);

  // Floating (early access), the page sits in a transparent view and the
  // panel rounds its own corners, so nothing behind it may paint.
  const layout = useAppAdvisorStore((s) => s.layout);
  const floating = layout === 'floating';
  // Docked in the main window's content area, the page draws only its panel
  // cards; the window material around them is the main window's.
  const docked = layout === 'docked';
  // Before paint, so no frame shows the body's background behind the panel.
  useLayoutEffect(() => {
    applyAppAdvisorBodyLayout(layout);
  }, [layout]);
  const notificationPlacement = useInAppNotificationPlacement();

  // Keep the App Advisor renderer's chat-store slices updated from the same
  // ChatEvent stream the main renderer consumes. Mount exactly once: the
  // main window keeps its own subscription and does not unsubscribe when
  // this surface mounts.
  useChatEventSubscriptions();
  // App Advisor's renderer receives its own chat events, so it declares the
  // chats it shows itself.
  useChatInterestDeclaration('app-advisor');
  useStaleChatCatchUp(staleChatCatchUpHost);
  // Local-only frame and delivery diagnostics for this renderer.
  useRendererDiagnostics();
  useAutoArchiveNotifications();
  // This isolated renderer has its own pipeline stores, so it installs its
  // own pipeline bridge: run cards and its Activity panel stay live. Global
  // worktree status (sidebar, overview) belongs to the main window.
  usePipelineRunsBridge({ trackGlobalStatus: false });

  // Required here as well as in `App.tsx`, not just there.
  // `setRendererBillingLaneAvailability` has exactly one call site — this hook
  // — so without it THIS renderer's `billingLaneRuntime` stays at
  // `UNKNOWN_AVAILABILITY` for the whole process lifetime. That is not inert:
  // this window still runs full lane resolution and re-stamping (catalog
  // hydration and `standaloneChatStore` both call
  // `syncActiveEmptyTabToDefaults`), and with every axis `undefined` no lane is
  // ever CONFIRMED unavailable — so `no-dispatchable-model` is unreachable, the
  // dead-end banner never renders, and a tab the main window correctly moved
  // off a dead lane gets seeded straight back onto it in the shared chat file.
  // App Advisor is Personal work, so its credits read never follows the main
  // window's organization context (CAN-3463).
  useBillingLaneRuntimeSync(APP_ADVISOR_AI_CREDITS_SCOPE);
  useDesktopBillingReadinessSync();

  // Hydrate every App Advisor Work Entry in this authoritative renderer, not
  // only the most recently selected entry initialized by the scoped workspace.
  // `hydrateForNavigation` re-checks focus after loading, so unread clears are
  // persisted even when the focus broadcast arrives before hydration finishes.
  useEffect(() => {
    void useAppAdvisorStore.getState().hydrateForNavigation();
  }, []);
  // A custom Bot's chats load when its page opens, often after the focus
  // broadcast: read them too, so its next reply alerts (CAN-8640).
  useSeenBotChatRead();
  // This renderer owns the Bots' composers, so a draft another window posts
  // for one of their chats lands here (CAN-9556 Rule D).
  useEffect(() => installChatDraftInbox(), []);

  // Bridge managed Claude Code terminal runtime transitions into chat-tab
  // status for this window's stores. Without it, terminal/auto-mode turns
  // set a tab to `streaming` on send but never flip it back to `idle` on
  // completion (terminal turns are not broadcast as `result` ChatEvents), so
  // the chat-interface-mode toggle stays disabled until the 30s
  // `verifyStreamingTabs` safety net fires. The main window mounts the same
  // sync in `App.tsx`; each renderer context needs its own (the underlying
  // initializer is idempotent per context).
  useEffect(() => {
    const dispose = initializeClaudeTerminalChatSync();
    return dispose;
  }, []);
  // The removal rule reads main's delegate and live background-task mirrors
  // (CAN-9781). This window has its own stores, so it follows main's pushes
  // itself; without them its task list offered Archive while work ran.
  useEffect(() => {
    const disposeActivity = initializeDelegationActivityStore();
    const disposeLiveBackgroundTasks = initializeLiveBackgroundTaskStore();
    return (): void => {
      disposeLiveBackgroundTasks();
      disposeActivity();
    };
  }, []);

  // This BrowserWindow has an isolated renderer/store instance, so it must
  // follow feature flags independently of the main window: the IPC snapshot,
  // and core's values for the flags core owns or shares (CAN-4181). Without
  // it the store keeps its LaunchDarkly-disabled defaults, which makes
  // fail-open UI such as the Claude terminal-mode toggle appear even when the
  // authoritative snapshot has disabled it.
  useEffect(() => useFeatureFlagsStore.getState().follow(), []);

  // Same for the Personal/organization context: without it this window's
  // store never hydrates, and every surface gated on it (the plugin picker's
  // installed-item statuses, CAN-7860) stays loading forever.
  useEffect(() => followWorkspaceContext(), []);

  // Archived-containers changed subscription — this popout is a separate
  // renderer with its own store instances, so background archive expiry must
  // be wired here as well as in the main window's App.tsx (the subscription
  // helper is idempotent per renderer context).
  useEffect(() => {
    ensureArchivedContainersSubscription();
  }, []);

  // App-link requests are sent back to the renderer that originated the
  // navigation. This isolated window therefore needs its own browser-event
  // subscription just like the main renderer.
  useEffect(() => {
    ensureBrowserEventSubscription();
  }, []);

  // Apply theme/color-mode/UI-scale on mount, then keep this separate renderer
  // in immediate lockstep with the main window by re-applying on every
  // cross-window preferences broadcast. See file header for why the
  // same-renderer preference event cannot be used here. App Advisor defaults
  // (model/thinking/plugins) ride the same broadcast so quick settings
  // changes in either window stay in sync.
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
      // This BrowserWindow owns a separate renderer/store instance. Drop any
      // send-time approval defaults cached before another window changed the
      // preferences so a stale privileged mode cannot survive the broadcast.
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

  // ⌘/Ctrl+W closes the focused surface's active tab when there is one to
  // close, exactly like that tab's "X" (CAN-3952); otherwise — the layout's
  // only chat, no active panel, an archive view over the grid, the chats-only
  // floating panel, or before the scoped bootstrap — it hides App Advisor,
  // like a browser closing its window with the last tab. The application
  // menu deliberately binds no accelerator to Close Window (the main window
  // owns that chord for close-tab — see main/menu.ts), so this surface
  // handles the chord itself and hides through the same main-process path
  // as its close button.
  // Not `window.close()`: under early access this page lives in a
  // `WebContentsView` (the floating panel or the full window), where
  // `window.close()` destroys the page instead of closing a window.
  //
  // ⌘/Ctrl+T is context-aware here too (ECW-7984): this window renders the
  // same panel grid as worktrees, so the chord creates the focused surface's
  // own tab type — a new App Advisor chat by default, a terminal/browser tab
  // when that surface is focused — resolved by the shared `runNewTabShortcut`
  // against this window's active Work Entry.
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent): void {
      // CAN-338: on Windows/Linux, a focused terminal owns Ctrl chords such
      // as Ctrl+T. App shortcuts remain Cmd-based on macOS. As in the main
      // window, a terminal with a registered find controller takes Cmd/Ctrl+F
      // and never resolves to a sibling surface's bar.
      if (isTerminalTarget(event.target)) {
        if (isShortcutEvent(event, 'f')) {
          runFindShortcut(event, () => null);
          return;
        }
        if (event.ctrlKey && !event.metaKey) return;
      }

      // ⌘/Ctrl+F opens the floating find bar for the focused chat or browser
      // (CAN-3048). This renderer has no `useGlobalShortcuts`, so route it here.
      if (runFindShortcut(event, resolveAppAdvisorFindFallback)) {
        return;
      }

      if (isShortcutEvent(event, 'w')) {
        event.preventDefault();
        const standalone = useStandaloneChatStore.getState();
        // The shown Bot only (BOTS-09): this renderer owns its chat scope.
        const entryId =
          standalone.activeChatProjectId === activeBotProjectId()
            ? standalone.activeWorkEntryId
            : null;
        // An archive view covers the grid; closing its hidden tab would
        // archive a chat the user cannot see.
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
          // On the docked Bot page a conversation's tab closes as its "X"
          // does there: off the strip, never archived. The Primary chat,
          // which has no "X", and a chat still working keep the old rules.
          const chats =
            useChatStore.getState().worktreeChats[
              `${target.projectId}/${entryId}`
            ];
          const activePanel = getActivePanel(
            makeWorktreePanelKey(target.projectId, entryId),
          );
          // Only the chat group's tabs ride the strip; ⌘W closes the one
          // that has focus.
          const focusedChatId =
            isBotConversationStripShown() &&
            activePanel?.kind === 'chat' &&
            activePanel.groupId === DEFAULT_CHAT_GROUP_ID
              ? activeChatTabId(target.projectId, entryId, activePanel.panelId)
              : undefined;
          if (focusedChatId !== undefined) {
            const focused = chats?.tabs.find((tab) => tab.id === focusedChatId);
            // A strip chat tab never closes through the layout, which
            // archives a chat with history: with no chat to match, nothing.
            if (focused === undefined) return;
            // The Primary has no close. As when it was the page's only tab,
            // ⌘W hides the page when the strip draws nothing else; with other
            // tabs it does nothing. The layout's chat panels don't count:
            // the strip keeps those it took off, undrawn.
            if (focused.role === 'primary') {
              if (botStripShowsOnlyPrimary(target.projectId, entryId))
                useAppAdvisorStore.getState().closeDialog();
              return;
            }
            // A busy chat falls through to the layout close, which refuses
            // it by the same `getChatTabCloseBlocker` that
            // `isBotConversationBusy` reads (with a notice for delegates or
            // background work).
            if (!isBotConversationBusy(target.projectId, focusedChatId)) {
              void closeBotConversationTab(target.projectId, focusedChatId);
              return;
            }
          }
          if (hasCloseableTabForShortcut(target)) {
            // Same path as the tab's "X": a busy chat refuses with its notice
            // and App Advisor stays visible. Do not consult the return value.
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
        // The shown Bot only (BOTS-09): this renderer owns its chat scope.
        if (standalone.activeChatProjectId !== activeBotProjectId()) {
          // Scoped bootstrap has not completed yet — safe no-op (the chord
          // stays consumed so it cannot fall through to anything else).
          return;
        }
        const entryId = standalone.activeWorkEntryId;
        if (entryId === null) {
          void standalone.createWorkEntry();
          return;
        }
        // Early access floating panel: it shows chats only, so the chord
        // starts a chat rather than following the panel the full layout
        // left active (a terminal, say).
        if (useAppAdvisorStore.getState().layout === 'floating') {
          void standalone.startNewChat();
          return;
        }
        runNewTabShortcut({
          projectId: activeBotProjectId(),
          worktreeId: entryId,
          target: event.target,
          createChatTab: (): void => {
            // On the docked Bot page a new chat starts beside the Bot's
            // Primary chat, as the strip's + does.
            if (isBotConversationStripShown()) {
              void startBotChatBesidePrimary();
              return;
            }
            void useStandaloneChatStore.getState().startNewChat();
          },
        });
        return;
      }

      // CAN-9059: Back closes the page while it is docked.
      if (runDockedAppAdvisorBackChord(event)) {
        return;
      }

      const standalone = useStandaloneChatStore.getState();
      // The shown Bot only (BOTS-09): this renderer owns its chat scope.
      if (standalone.activeChatProjectId !== activeBotProjectId()) {
        return;
      }
      const entryId = standalone.activeWorkEntryId;
      if (entryId === null) {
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
            .catch(() => {
              // Errors surface through browser events; keep the chord claimed.
            });
        }
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return (): void => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, []);

  // Subscribe to the authoritative window-state broadcast from the main
  // process. Do NOT assume `open: true` at mount time — `ensureWindow`
  // creates this BrowserWindow hidden, so visibility must come from
  // `getWindowState()` + `onWindowStateChanged`. Unread clearing keys on
  // focus, so a visible-but-blurred window still accrues unread activity.
  useEffect(() => {
    void window.api.appAdvisor.getWindowState().then((state) => {
      useAppAdvisorStore.getState().syncWindowState(state);
    });
    const off = window.api.appAdvisor.onWindowStateChanged((state) => {
      useAppAdvisorStore.getState().syncWindowState(state);
    });
    return off;
  }, []);

  // Handle one-way commands from the main process (audit transcript
  // follow-through and quick prompt send). A fired watcher is not one of
  // them: main delivers it straight into the chat queue. Quick prompts are
  // intentionally non-idempotent. Commands run one at a time in delivery
  // order, `select_bot` included (BOTS-09). The runner shows the Bot each
  // command runs on before this handler sees it, and shows the default Bot
  // only once main's held commands ran (CAN-7405): the first new Bot starts
  // this renderer.
  useEffect(() => {
    return startBotRendererCommands(async (command): Promise<void> => {
      if (command.type === 'select_chat') {
        // Resolves the owning Work Entry through the Work Entries IPC and
        // selects entry + tab (archived chats open their transcript).
        const selected = await useStandaloneChatStore
          .getState()
          .selectChat(command.chatId);
        if (!selected) return;
        // The Bot shown: the default Bot, or the custom Bot whose
        // `select_bot` named this chat (CAN-8614).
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
          // A renderer store value cannot cross the window boundary, so
          // the turn target arrives on the IPC command and is re-raised
          // here for this window's `ChatMessageList` to consume.
          useNavigationStore.getState().openChatTurn({
            projectId,
            chatId: command.chatId,
            userMessageId: command.userMessageId,
          });
        }
        return;
      }
      if (command.type === 'select_entry') {
        await useStandaloneChatStore
          .getState()
          .selectWorkEntry(command.entryId);
        // Selection landed — dismiss the archived viewer last so a
        // restore reads as one transition (no flash of the grid behind).
        useArchivedContainersStore.getState().closeViewer();
        return;
      }
      if (command.type === 'open_archived_container') {
        // The viewer's state lives in THIS window's store — cross-window
        // entry points (Cmd+K, archived.* actions) route here via the
        // window-open request instead of mutating their own instance.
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
        // Archive state is renderer-local. Cross-window requests must land
        // in this popout before opening either the overview or its
        // user-owned destructive confirmation. It is the shown Bot's: the
        // default Bot's, or the custom Bot whose `select_bot` carried it
        // (CAN-9797).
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
        // The main sidebar's Archive on an Orchestrator chat row (CAN-9018).
        // This store owns the chat, so it archives it as its own Archive
        // does and, when it is open here, moves to the next chat or the
        // Primary. Awaited so a later selection runs after it.
        await useStandaloneChatStore
          .getState()
          .deleteWorkEntry(command.entryId, APP_ADVISOR_PROJECT_ID, {
            lockAfterArchive: true,
          });
        return;
      }
      if (command.type === 'new_entry') {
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
      if (command.type === 'focus_composer') {
        requestAnimationFrame(() => {
          document.dispatchEvent(new CustomEvent('canopy:focus-chat-input'));
        });
        return;
      }
      if (command.type === 'send_quick_prompt') {
        // A quick prompt opens a new chat in the Work Entry main chose
        // for it: one created for the prompt (the main-side create
        // dedupes truly empty entries) or an existing entry an automation
        // targeted. The pre-assigned chat id is preserved so follow-up UI
        // state can link to it.
        // The transcript list is code-split: load it first, as Home's first
        // send does, so the chat paints the prompt, not a loading spinner.
        // A failed load is recorded, and the chat falls back to loading it.
        await loadChatMessageListModule().catch((error: unknown): void => {
          reportClientAppError(error);
        });
        await useStandaloneChatStore.getState().createWorkEntryChatWithMessage({
          chatId: command.chatId,
          entryId: command.entryId,
          removeEntryOnFailure: command.removeEntryOnFailure,
          replaceActiveEmpty: command.replaceActiveEmpty,
          title: command.title,
          message: command.text,
          config: {
            model: command.model,
            planMode: command.planMode,
            fileReferences: command.fileReferences,
            modelConfig: command.modelConfig,
            thinkingLevel: command.thinkingLevel,
            providerType: command.providerType,
            pluginSelections: command.pluginSelections,
            ...(command.approvalMode
              ? { approvalMode: command.approvalMode }
              : {}),
          },
          sendOptions: {
            initiationSource: command.initiationSource,
            automationName: command.automationName,
            userMessageId: command.userMessageId,
            planMode: command.planMode,
            ...(command.packageOverlay
              ? { packageOverlay: command.packageOverlay }
              : {}),
          },
        });
        return;
      }
    }, ipcCanopyClient.bots);
  }, []);

  return (
    // The selected Personal or organization context, for the share panels
    // this window opens, as in the main window.
    <DesktopResourceContextProvider>
      <Surface
        variant={floating || docked ? 'section' : 'app-pane'}
        extent="viewport"
        className="flex w-screen flex-col overflow-hidden"
      >
        <AppAdvisorWindowRuntimeBridge />
        <ArchiveScheduleWarningHost />
        {/* App Advisor's chat sits on its own raised panel, so its user
          bubbles are flat and muted; docked, it is a normal chat page. */}
        <MutedUserBubblesContext.Provider value={!docked}>
          <AgentSentSenderOpenerProvider opener={appAdvisorWindowSenderOpener}>
            <ClientBotIdentityDirectoryProvider>
              {/* Names the Bot in this window's Bot chat alerts (CAN-8615). */}
              <BotChatNamesSync />
              {/* This window's Bot registry read: which Bots it may write
                for and show (BOTS-09). */}
              <BotsSnapshotProvider>
                <BotWriteAdmissionSync />
                {/* Empty Bot chats show the Bot's setup (CAN-10615). */}
                <BotEmptyStateProvider onOpenSettings={openSettingsAt}>
                  <AppAdvisorWorkspaceSurface
                    settingsModalOpen={settings !== null}
                    onOpenSettings={(): void => setSettings({})}
                  />
                </BotEmptyStateProvider>
                {/* Inside the registry read: settings show how many
                  workflows run in the Bot (BOTS-15). */}
                {settings !== null && (
                  <AppAdvisorWindowSettings
                    {...settings}
                    onClose={(): void => setSettings(null)}
                  />
                )}
                {/* "Review Bot mode" from a Bot's Schedules tab. */}
                <DesktopBotModeReviewHost />
              </BotsSnapshotProvider>
            </ClientBotIdentityDirectoryProvider>
          </AgentSentSenderOpenerProvider>
        </MutedUserBubblesContext.Provider>
        <UsageLimitResumeModal />
        <SurfaceFindHost />
        {/* No-drag like the main window's corner (CAN-5711): a drag region
          under a notification would take its clicks. */}
        <div
          className={`electron-no-drag ${getInAppNotificationContainerClasses(
            notificationPlacement,
            {
              // The notification stack starts top corners below the header.
              clearHeader: true,
            },
          )}`}
          // The corner's own `z-toast` class must not freeze a Browser page
          // under it: the slot below decides for its toasts.
          data-canopy-browser-native-overlay="false"
        >
          {/* Over a live Browser page the toasts move into a native overlay
            layer above it, so the page keeps running under them. */}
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
        {/* Files and visuals share from here; skills, plugins and pipelines
          need the main window's inventory and editors. */}
        <ChatShareHost hostWindow="orchestrator" />
      </Surface>
    </DesktopResourceContextProvider>
  );
}
