import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useShallow } from 'zustand/shallow';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { useOptionalCanopyClient } from '@canopy/app-state/CanopyClientProvider';
import {
  deriveBotsSection,
  needsBotScopeChoice,
  newBotAvailable,
  useBotsSidebarActions,
  useSharedBotsSnapshot,
  type BotsSidebarActions,
} from '@canopy/app-state/bots';
import type { BotsSnapshot, BotsWriteFailureReason } from '@canopy/app-core';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import {
  APP_ADVISOR_BOT_ID,
  botIdForProjectId,
  isBotId,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';
import { isBotLive } from '@canopy/protocol/bot-liveness';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import {
  BOT_PAUSE_COPY,
  BotsSidebarSection,
  HideBotDialog,
  MigrateToBotDialog,
  NEW_BOT_COPY,
  type BotOpenOrigin,
  type BotRowStatus,
  type BotsMenuProject,
} from '@canopy/ui-app/bots';
import {
  refreshAppAdvisorSidebarEntries,
  useAppAdvisorEntryListRevision,
} from '@/components/app-advisor/AppAdvisorSidebarEntries';
import { useAutomationScope } from '@/hooks/useAutomationScope';
import { useBotsListFocusStore } from '@/stores/botsListFocusStore';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import {
  desktopSidebarSectionsStore,
  useDesktopSidebarSections,
} from '@/stores/sidebarSectionsStore';
import { sidebarSectionCollapseKey } from '@canopy/app-state';
import { openBotFromSidebar } from './openBot';
import { useDesktopBotsScope } from './useDesktopBotsScope';
import { useBotScopeMove } from './useBotScopeMove';
import { DesktopChooseBotScopeDialog } from './DesktopChooseBotScopeDialog';
import { LegacyTaskMigrationPendingEntries } from './LegacyTaskMigrationPendingEntries';
import { useLegacyTaskMigration } from './useLegacyTaskMigration';
import { useDesktopBotWorkEnabled } from '@/lib/bots/bot-work-enabled';
import { openBotWork } from '@/lib/bots/open-bot-work';
import { useShownCustomBot } from './useBotWorkspace';
import { isRemoteWindow } from '@/client/relay-call';
import { useDesktopSuggestedBots } from './useDesktopSuggestedBots';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import { useBotOpeningStore } from '@/stores/botOpeningStore';
import { useFirstJobOpeningStore } from '@/stores/firstJobOpeningStore';
import {
  useChatSidebarStore,
  type ChatSidebarState,
} from '@/stores/chatSidebarStore';
import { useChatStore } from '@/stores/chatStore';
import { workEntryAwaitsQuestion } from '@/lib/bots/question-waiting';
import { useSeenBotChatRead } from '@/lib/bots/shown-bot-read';
import { useBotProjectsTracked } from '@/lib/bots/bot-chats-tracked';
import { useBotShareDialogStore } from '@/stores/botShareDialogStore';
import { useBotUpdatesStore } from '@/stores/botUpdatesStore';
import { useBotPauseStore } from '@/stores/botPauseStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { BotShareDialogHost } from './share/BotShareDialogHost';
import { DesktopBotHoverPreview } from './DesktopBotHoverPreview';
import { useDesktopBotSignInSites } from './useDesktopBotSignInSites';
import { useWaitingDecisionsByBot } from '@canopy/ui-app/bots/decisions';
import { useIsPageAvailable } from '@/lib/navigation/page-availability';
import {
  parkNewBotSetup,
  resumeNewBotDraft,
  startNewBotDraft,
  useNewBotSetupStore,
} from '@/stores/newBotSetupStore';

const NO_STATUS: BotRowStatus = {};
const WORKING = 1;
const UNREAD = 2;
const WAITING = 4;

function customBotActivity(
  worktrees: ChatSidebarState['worktrees'],
): Record<string, number> {
  const activity: Record<string, number> = {};
  for (const [key, worktree] of Object.entries(worktrees)) {
    const slash = key.indexOf('/');
    if (slash < 0) continue;
    const botId = botIdForProjectId(key.slice(0, slash));
    if (botId === null || botId === APP_ADVISOR_BOT_ID) continue;
    let bits = activity[botId] ?? 0;
    for (const tab of worktree.tabs) {
      if (tab.status === 'streaming') bits |= WORKING;
      if (tab.unread === true) bits |= UNREAD;
    }
    if (bits !== 0) activity[botId] = bits;
  }
  return activity;
}

function customBotsWaiting(
  state: Parameters<typeof workEntryAwaitsQuestion>[0],
): string {
  const waiting = new Set<string>();
  for (const key in state.worktreeChats) {
    const slash = key.indexOf('/');
    if (slash < 0) continue;
    const botId = botIdForProjectId(key.slice(0, slash));
    if (botId === null || botId === APP_ADVISOR_BOT_ID) continue;
    if (workEntryAwaitsQuestion(state, key)) waiting.add(botId);
  }
  return [...waiting].sort().join(',');
}

export interface DesktopBotsSidebarInput {
  readonly appAdvisorOpen: boolean;
  readonly appAdvisorThinking: boolean;
  readonly appAdvisorUnread: boolean;
  readonly appAdvisorQuestionWaiting: boolean;
  readonly onOpenAppAdvisor: () => void;
  readonly onOpenBotsList: () => void;
}

export interface DesktopBotsSidebar {
  readonly visible: boolean;
  readonly section: ReactNode;
  readonly snapshot: BotsSnapshot;
  readonly selectedBotId: string | null;
  readonly selectedPinnedProjectId: string | null;
  readonly onOpenBot: (botId: string, origin?: BotOpenOrigin) => void;
  readonly onOpenBotSettings: (botId: string) => void;
  readonly statusFor: (botId: string) => BotRowStatus;
  readonly actions: BotsSidebarActions;
}

export function useBotsSectionVisible(): boolean {
  const enabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const snapshot = useSharedBotsSnapshot();
  return enabled && deriveBotsSection(snapshot) !== null;
}

export function useDesktopBotsSidebar(
  input: DesktopBotsSidebarInput,
): DesktopBotsSidebar {
  const visible = useBotsSectionVisible();
  const raw = useSharedBotsSnapshot();
  const botsScope = useDesktopBotsScope(raw);
  const { snapshot, filter: scope, pinProjectsFor } = botsScope;
  const collapsed = useDesktopSidebarSections(
    (s) => s.rendered.collapsed[sidebarSectionCollapseKey('bots')] === true,
  );
  const botOrder = useDesktopSidebarSections((s) => s.rendered.botOrder);
  const onReorderBots = useCallback((order: readonly string[]): void => {
    void desktopSidebarSectionsStore.setBotOrder(order);
  }, []);
  const client = useOptionalCanopyClient();
  const [writeFailure, setWriteFailure] =
    useState<BotsWriteFailureReason | null>(null);
  const { onOpenBotsList } = input;
  const onArchive = useCallback(
    (bot: BotRecord): void => {
      const focus = useBotsListFocusStore.getState();
      focus.focus(bot.botId);
      focus.requestArchive(bot.botId);
      onOpenBotsList();
    },
    [onOpenBotsList],
  );
  const placementActions = useBotsSidebarActions(
    client?.capabilities.bots === true ? client.bots : undefined,
    snapshot,
    {
      onWriteFailed: setWriteFailure,
      onWriteSucceeded: () => setWriteFailure(null),
      onArchive,
    },
  );
  const [hiding, setHiding] = useState<{
    readonly bot: BotRecord;
    readonly busy: boolean;
    readonly error: string | null;
  } | null>(null);
  const pausable = !isRemoteWindow();
  const actions = useMemo(
    (): BotsSidebarActions =>
      pausable
        ? {
            ...placementActions,
            hideFromSidebar: (bot: BotRecord): void => {
              if (bot.kind === 'default') placementActions.hideFromSidebar(bot);
              else setHiding({ bot, busy: false, error: null });
            },
          }
        : placementActions,
    [pausable, placementActions],
  );
  const onHideConfirmed = useCallback(
    (pause: boolean): void => {
      if (hiding === null || hiding.busy) return;
      const { bot } = hiding;
      if (!pause) {
        placementActions.hideFromSidebar(bot);
        setHiding(null);
        return;
      }
      setHiding({ bot, busy: true, error: null });
      useBotPauseStore
        .getState()
        .setPaused(bot.botId, true)
        .then(() => {
          const current =
            snapshot.status === 'ready'
              ? snapshot.bots.find((one) => one.botId === bot.botId)
              : undefined;
          placementActions.hideFromSidebar(current ?? bot);
          setHiding(null);
        })
        .catch((failure: unknown) => {
          reportClientAppError(failure);
          setHiding({ bot, busy: false, error: BOT_PAUSE_COPY.pauseFailed });
        });
    },
    [hiding, placementActions, snapshot],
  );
  const pausedBots = useBotPauseStore((s) => s.paused);
  const dismissWriteFailure = useCallback(
    (): void => setWriteFailure(null),
    [],
  );
  const { projectsInContext } = useAutomationScope();
  const projects = useMemo(
    (): BotsMenuProject[] =>
      projectsInContext.map((project) => ({
        id: project.id,
        name: project.name,
      })),
    [projectsInContext],
  );
  const {
    appAdvisorOpen,
    appAdvisorThinking,
    appAdvisorUnread,
    appAdvisorQuestionWaiting,
    onOpenAppAdvisor,
  } = input;

  const shownCustomBot = useShownCustomBot();
  const shownCustomBotId =
    appAdvisorOpen && shownCustomBot !== null ? shownCustomBot.botId : null;
  useSeenBotChatRead();
  useBotProjectsTracked(
    visible && snapshot.status === 'ready'
      ? snapshot.bots
          .filter((bot) => bot.botId !== APP_ADVISOR_BOT_ID && isBotLive(bot))
          .map((bot) => projectIdForBotId(bot.botId))
          .sort()
          .join(',')
      : '',
  );
  const [openedFrom, setOpenedFrom] = useState<{
    readonly botId: string;
    readonly pinnedProjectId: string;
  } | null>(null);
  const setup = useNewBotSetupStore((s) => s.setup);
  const setupBotId = setup.kind === 'chat' ? setup.botId : null;
  const firstJobOpening = useFirstJobOpeningStore((s) => s.opening !== null);
  const selectedBotId =
    setup.kind === 'chat' && setup.shown
      ? setupBotId
      : (shownCustomBotId ??
        (appAdvisorOpen || firstJobOpening ? APP_ADVISOR_BOT_ID : null));
  const selectedPinnedProjectId =
    openedFrom !== null && openedFrom.botId === selectedBotId
      ? openedFrom.pinnedProjectId
      : null;

  const defaultStatus = useMemo(
    (): BotRowStatus => ({
      working: appAdvisorThinking,
      hasUnread: appAdvisorUnread,
      hasPendingQuestion: appAdvisorQuestionWaiting,
    }),
    [appAdvisorQuestionWaiting, appAdvisorThinking, appAdvisorUnread],
  );
  const activity = useChatSidebarStore(
    useShallow((s) => customBotActivity(s.worktrees)),
  );
  const waitingBots = useChatStore(customBotsWaiting);
  const customStatuses = useMemo((): ReadonlyMap<string, BotRowStatus> => {
    const statuses = new Map<string, BotRowStatus>();
    const waiting = new Set(waitingBots === '' ? [] : waitingBots.split(','));
    const botIds = new Set([...Object.keys(activity), ...waiting]);
    for (const botId of botIds) {
      const bits = (activity[botId] ?? 0) | (waiting.has(botId) ? WAITING : 0);
      statuses.set(botId, {
        working: (bits & WORKING) !== 0,
        hasUnread: (bits & UNREAD) !== 0,
        hasPendingQuestion: (bits & WAITING) !== 0,
      });
    }
    return statuses;
  }, [activity, waitingBots]);
  const openingBotId = useBotOpeningStore((s) => s.openingBotId);
  const updates = useBotUpdatesStore((s) => s.updates);
  useEffect(() => {
    if (visible) useBotUpdatesStore.getState().checkAllOnce();
  }, [visible]);
  useEffect(() => {
    if (visible && pausable) useBotPauseStore.getState().load();
  }, [visible, pausable]);
  const signInSites = useDesktopBotSignInSites(visible && pausable);
  const decisionsAvailable = useIsPageAvailable('decisions');
  const waitingDecisions = useWaitingDecisionsByBot(
    visible && decisionsAvailable && client?.capabilities.bots === true
      ? client.bots
      : undefined,
  );
  const statusFor = useCallback(
    (botId: string): BotRowStatus => {
      let status =
        botId === APP_ADVISOR_BOT_ID
          ? defaultStatus
          : (customStatuses.get(botId) ?? NO_STATUS);
      if (updates[botId]?.status === 'available')
        status = { ...status, updateAvailable: true };
      if (pausedBots.has(botId)) status = { ...status, paused: true };
      const needsLoginSites = signInSites.get(botId);
      if (needsLoginSites !== undefined)
        status = { ...status, needsLoginSites };
      const decisions = waitingDecisions?.get(botId) ?? 0;
      if (decisions > 0) status = { ...status, waitingDecisions: decisions };
      return botId === openingBotId ? { ...status, opening: true } : status;
    },
    [
      customStatuses,
      defaultStatus,
      openingBotId,
      pausedBots,
      signInSites,
      updates,
      waitingDecisions,
    ],
  );
  const onOpenBot = useCallback(
    (botId: string, origin?: BotOpenOrigin): void => {
      parkNewBotSetup();
      setOpenedFrom(
        origin === undefined
          ? null
          : { botId, pinnedProjectId: origin.pinnedProjectId },
      );
      openBotFromSidebar(
        botId,
        {
          openAppAdvisor: onOpenAppAdvisor,
          openCustomBot: (customBotId, contextProjectId) =>
            useAppAdvisorStore.getState().openBot(customBotId, {
              docked: true,
              ...(contextProjectId === undefined ? {} : { contextProjectId }),
            }),
        },
        origin,
      );
    },
    [onOpenAppAdvisor],
  );
  const [choosing, setChoosing] = useState<{
    readonly bot: BotRecord;
    readonly open: () => void;
  } | null>(null);
  const choosingRef = useRef(choosing);
  useEffect(() => {
    choosingRef.current = choosing;
  }, [choosing]);
  const moveBot = useBotScopeMove(
    client?.capabilities.bots === true ? client.bots : undefined,
  );
  const openInScope = useCallback(
    (botId: string, open: () => void): void => {
      const bot =
        raw.status === 'ready'
          ? raw.bots.find((candidate) => candidate.botId === botId)
          : undefined;
      if (
        bot !== undefined &&
        moveBot !== null &&
        needsBotScopeChoice(botsScope.viewOf(bot), botsScope)
      ) {
        setChoosing({ bot, open });
        return;
      }
      open();
    },
    [botsScope, moveBot, raw],
  );
  const onOpenBotRow = useCallback(
    (botId: string, origin?: BotOpenOrigin): void =>
      openInScope(botId, () => onOpenBot(botId, origin)),
    [onOpenBot, openInScope],
  );
  const onOpenBotSettings = useCallback((botId: string): void => {
    useAppAdvisorStore.getState().openBot(botId, {
      docked: true,
      openSettings: true,
    });
  }, []);
  const workEnabled = useDesktopBotWorkEnabled() && !isRemoteWindow();
  const onOpenBotWork = useCallback(
    (botId: string): void =>
      openInScope(botId, () => {
        parkNewBotSetup();
        openBotWork(botId, null, 'bot_menu');
      }),
    [openInScope],
  );
  const onShareBot = useCallback((botId: string): void => {
    useBotShareDialogStore.getState().open(botId);
  }, []);
  const openCommandPalette = useNavigationStore((s) => s.openCommandPalette);
  const onSearchBotHistory = useCallback(
    (botId: string): void => {
      if (!isBotId(botId)) return;
      openCommandPalette('', { historyProjectId: projectIdForBotId(botId) });
    },
    [openCommandPalette],
  );
  const canCreate = newBotAvailable(
    client?.capabilities.bots === true ? client.bots : undefined,
    snapshot,
  );
  const migration = useLegacyTaskMigration(canCreate, snapshot, {
    onMigrated: (botId) => onOpenBot(botId),
    onSettled: refreshAppAdvisorSidebarEntries,
    listRevision: useAppAdvisorEntryListRevision(),
  });
  const { pending: pendingMigrations, open: resumeMigration } = migration;
  const suggestions = useDesktopSuggestedBots(
    visible && !isRemoteWindow(),
    snapshot,
  );
  const onNewBot = useCallback((): void => startNewBotDraft(), []);
  const draftRow = useMemo(
    () =>
      setup.kind === 'chat' && setup.botId === null
        ? {
            title: setup.named ? setup.name : NEW_BOT_COPY.newBot,
            ...(setup.named ? { glyph: setup.glyph } : {}),
            selected: setup.shown,
            onOpen: resumeNewBotDraft,
          }
        : undefined,
    [setup],
  );
  const onCollapsedChange = useCallback((next: boolean): void => {
    void desktopSidebarSectionsStore.setSectionCollapsed('bots', next);
  }, []);
  const renderBotNotices = useCallback(
    (botId: string): ReactNode => (
      <>
        {botId === APP_ADVISOR_BOT_ID && pendingMigrations.length > 0 && (
          <LegacyTaskMigrationPendingEntries
            pending={pendingMigrations}
            onResume={resumeMigration}
          />
        )}
      </>
    ),
    [pendingMigrations, resumeMigration],
  );
  const renderHoverPreview = useCallback(
    (bot: BotRecord, status: BotRowStatus | undefined): ReactNode => (
      <DesktopBotHoverPreview bot={bot} status={status} />
    ),
    [],
  );
  const section = visible ? (
    <>
      <BotsSidebarSection
        snapshot={snapshot}
        collapsed={collapsed}
        onCollapsedChange={onCollapsedChange}
        selectedBotId={selectedPinnedProjectId === null ? selectedBotId : null}
        onOpenBot={onOpenBotRow}
        onOpenBotsList={onOpenBotsList}
        onOpenBotSettings={onOpenBotSettings}
        {...(draftRow === undefined ? {} : { draftRow })}
        {...(setupBotId === null ? {} : { firstBotId: setupBotId })}
        {...(workEnabled ? { onOpenBotWork } : {})}
        onSearchBotHistory={onSearchBotHistory}
        onShareBot={onShareBot}
        statusFor={statusFor}
        renderHoverPreview={renderHoverPreview}
        renderBotNotices={renderBotNotices}
        actions={actions}
        projects={projects}
        projectsFor={pinProjectsFor}
        {...(scope === undefined ? {} : { scope })}
        writeFailure={writeFailure}
        onDismissWriteFailure={dismissWriteFailure}
        {...(canCreate ? { onNewBot } : {})}
        {...(suggestions === undefined ? {} : { suggestions })}
        botOrder={botOrder}
        onReorderBots={onReorderBots}
      />
      <BotShareDialogHost />
      {hiding === null ? null : (
        <HideBotDialog
          botName={hiding.bot.name}
          busy={hiding.busy}
          error={hiding.error}
          onConfirm={onHideConfirmed}
          onClose={(): void => {
            if (!hiding.busy) setHiding(null);
          }}
        />
      )}
      {choosing === null || moveBot === null ? null : (
        <DesktopChooseBotScopeDialog
          bot={choosing.bot}
          scope={botsScope}
          onConfirm={async (target): Promise<boolean> => {
            const { bot, open } = choosing;
            const ok = await moveBot(bot, target);
            if (ok && choosingRef.current?.bot.botId === bot.botId) {
              setChoosing(null);
              open();
            }
            return ok;
          }}
          onClose={(): void => setChoosing(null)}
        />
      )}
      <MigrateToBotDialog dialog={migration} projects={projects} />
    </>
  ) : null;
  return {
    visible,
    section,
    snapshot,
    selectedBotId,
    selectedPinnedProjectId,
    onOpenBot: onOpenBotRow,
    onOpenBotSettings,
    statusFor,
    actions,
  };
}
