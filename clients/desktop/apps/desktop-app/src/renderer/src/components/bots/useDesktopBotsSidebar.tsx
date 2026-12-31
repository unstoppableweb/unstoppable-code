/**
 * The shared Bots section in the desktop sidebar (BOTS-08). While the `bots`
 * Labs experiment is on and the registry has loaded, the section replaces
 * the Orchestrator nav row (decision D1): the default Bot is its first row
 * unless the person pins another above it. Each Bot is one row (CAN-10248):
 * its row opens its Primary chat, for the Orchestrator and custom Bots alike,
 * and the Bot page's Conversations lists its other chats, Tasks and channel
 * conversations. Only a migration main still holds is listed under the
 * Orchestrator's row, until it finishes (CAN-9556 Rule P). Bot rows carry
 * the person's placement menus (Pin to top, Pin to project, Hide from
 * sidebar), written through the registry; the
 * header's ••• lists hidden Bots. Hide from sidebar hides the row only: the
 * Bot keeps running. Archive (BOTS-56) opens the Bots list to confirm it.
 * The header's **+** opens New Bot (BOTS-26) over the current page and opens
 * the Bot once created. Off, the sidebar is exactly as before.
 * Every row shows its Bot's working spinner and unread dot across all its
 * chats (CAN-8950), and a question any of them waits on (CAN-9517).
 */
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
import { useShownCustomBot } from './useBotWorkspace';
import { isRemoteWindow } from '@/client/relay-call';
import { useDesktopSuggestedBots } from './useDesktopSuggestedBots';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import { useBotOpeningStore } from '@/stores/botOpeningStore';
import { setBotConversationsMigrate } from '@/stores/botConversationsStore';
import {
  useChatSidebarStore,
  type ChatSidebarState,
} from '@/stores/chatSidebarStore';
import { useChatStore } from '@/stores/chatStore';
import { workEntryAwaitsQuestion } from '@/lib/bots/question-waiting';
import { useSeenBotChatRead } from '@/lib/bots/shown-bot-read';
import { useCustomBotsSavedUnreadTracked } from '@/lib/bots/bot-chats-tracked';
import { useBotShareDialogStore } from '@/stores/botShareDialogStore';
import { useBotUpdatesStore } from '@/stores/botUpdatesStore';
import { useBotPauseStore } from '@/stores/botPauseStore';
import { BotShareDialogHost } from './share/BotShareDialogHost';
import { DesktopBotHoverPreview } from './DesktopBotHoverPreview';
import {
  leaveNewBotSetup,
  startNewBotDraft,
  useNewBotSetupStore,
} from '@/stores/newBotSetupStore';

const NO_STATUS: BotRowStatus = {};
const WORKING = 1;
const UNREAD = 2;
const WAITING = 4;

/**
 * Each custom Bot's activity across its chats in this renderer's read-only
 * mirror, as bit flags by Bot ID: a running turn (`WORKING`) and a reply not
 * yet seen (`UNREAD`). The same tab fields feed the Orchestrator row
 * (App.tsx). The mirror gains a custom Bot's chat when its first chat event
 * arrives, or at load when main names it in a turn (`trackBotScopes`). Idle
 * Bots are absent.
 */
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

/**
 * Custom Bots with a chat blocked on the person (an approval card or a
 * question), as sorted comma-joined Bot IDs so the selector compares by value.
 */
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
  /** The Orchestrator is open in any layout. */
  readonly appAdvisorOpen: boolean;
  readonly appAdvisorThinking: boolean;
  readonly appAdvisorUnread: boolean;
  /**
   * A chat of the Orchestrator's, its Primary's included, waits on a
   * question (`botAwaitsQuestion`), as for its nav row (CAN-9517).
   */
  readonly appAdvisorQuestionWaiting: boolean;
  /** Opens the Orchestrator exactly as its nav row did. */
  readonly onOpenAppAdvisor: () => void;
  /** Opens the Bots list page. */
  readonly onOpenBotsList: () => void;
}

export interface DesktopBotsSidebar {
  /** The section shows, so the Orchestrator nav row must not. */
  readonly visible: boolean;
  readonly section: ReactNode;
  /** The registry snapshot, for the pinned rows under project headers. */
  readonly snapshot: BotsSnapshot;
  /** The Bot whose row is the current destination. */
  readonly selectedBotId: string | null;
  /**
   * The pinned row a shown Bot was opened from: that row stays selected
   * instead of the Bots section's (02-product-and-ux.md › Bot workspace).
   */
  readonly selectedPinnedProjectId: string | null;
  readonly onOpenBot: (botId: string, origin?: BotOpenOrigin) => void;
  /** Opens a Bot's settings, as the Bot page header's gear does. */
  readonly onOpenBotSettings: (botId: string) => void;
  readonly statusFor: (botId: string) => BotRowStatus;
  /** The person's placement writes, shared with the pinned rows. */
  readonly actions: BotsSidebarActions;
}

/** Whether the Bots section replaces the Orchestrator row in this window. */
export function useBotsSectionVisible(): boolean {
  const enabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const snapshot = useSharedBotsSnapshot();
  return enabled && deriveBotsSection(snapshot) !== null;
}

export function useDesktopBotsSidebar(
  input: DesktopBotsSidebarInput,
): DesktopBotsSidebar {
  const visible = useBotsSectionVisible();
  // CAN-10683: each Bot listed only in its scope, with its pins read there;
  // the pinned rows and their menus read the same scoped snapshot.
  const raw = useSharedBotsSnapshot();
  const botsScope = useDesktopBotsScope(raw);
  const { snapshot, filter: scope, pinProjectsFor } = botsScope;
  const collapsed = useDesktopSidebarSections(
    (s) => s.rendered.collapsed[sidebarSectionCollapseKey('bots')] === true,
  );
  // The order the person dragged the Bots into (CAN-10632).
  const botOrder = useDesktopSidebarSections((s) => s.rendered.botOrder);
  const onReorderBots = useCallback((order: readonly string[]): void => {
    void desktopSidebarSectionsStore.setBotOrder(order);
  }, []);
  const client = useOptionalCanopyClient();
  const [writeFailure, setWriteFailure] =
    useState<BotsWriteFailureReason | null>(null);
  const { onOpenBotsList } = input;
  // Archive (BOTS-56) opens the Bots list on the Bot, which asks for the
  // confirmation and shows the archive's progress.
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
  // CAN-10682: Hide from sidebar on a custom Bot asks whether to pause its
  // routines and triggers too. The pause runs first; the Bot is hidden only
  // once it went through. Remote windows keep the plain hide.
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
          // The record as it is now: the Bot may have changed meanwhile.
          const current =
            snapshot.status === 'ready'
              ? snapshot.bots.find((one) => one.botId === bot.botId)
              : undefined;
          placementActions.hideFromSidebar(current ?? bot);
          setHiding(null);
        })
        .catch((failure: unknown) => {
          // Not hidden: the Bot stays in the sidebar and the dialog says so.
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

  // The custom Bot the Bot renderer shows carries the selection (BOTS-09).
  const shownCustomBot = useShownCustomBot();
  const shownCustomBotId =
    appAdvisorOpen && shownCustomBot !== null ? shownCustomBot.botId : null;
  useSeenBotChatRead();
  // Each listed custom Bot's saved unread reaches its row (CAN-10355).
  useCustomBotsSavedUnreadTracked(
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
  // The shown Bot's row carries the selection, whichever of its
  // conversations the page shows: its row is the one way into it (CAN-10248).
  // While the New Bot setup shows, its draft row or its new Bot's row does.
  const setup = useNewBotSetupStore((s) => s.setup);
  const setupBotId = setup.kind === 'chat' ? setup.botId : null;
  const selectedBotId =
    setup.kind === 'chat'
      ? setupBotId
      : (shownCustomBotId ?? (appAdvisorOpen ? APP_ADVISOR_BOT_ID : null));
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
  // The row a click is opening shows a spinner until its chat shows
  // (CAN-8917).
  const openingBotId = useBotOpeningStore((s) => s.openingBotId);
  // CAN-9529: shared Bot copies with a newer version, checked once per
  // window when the section first shows.
  const updates = useBotUpdatesStore((s) => s.updates);
  useEffect(() => {
    if (visible) useBotUpdatesStore.getState().checkAllOnce();
  }, [visible]);
  useEffect(() => {
    if (visible && pausable) useBotPauseStore.getState().load();
  }, [visible, pausable]);
  const statusFor = useCallback(
    (botId: string): BotRowStatus => {
      let status =
        botId === APP_ADVISOR_BOT_ID
          ? defaultStatus
          : (customStatuses.get(botId) ?? NO_STATUS);
      if (updates[botId]?.status === 'available')
        status = { ...status, updateAvailable: true };
      if (pausedBots.has(botId)) status = { ...status, paused: true };
      return botId === openingBotId ? { ...status, opening: true } : status;
    },
    [customStatuses, defaultStatus, openingBotId, pausedBots, updates],
  );
  const onOpenBot = useCallback(
    (botId: string, origin?: BotOpenOrigin): void => {
      leaveNewBotSetup();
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
  // CAN-10684 rule J: a click on a Bot nothing places, for a person with an
  // organization, first asks where it belongs. Confirm moves it there
  // through main, switches the window when it differs and then opens it;
  // Cancel changes nothing and opens nothing.
  const [choosing, setChoosing] = useState<{
    readonly bot: BotRecord;
    readonly origin: BotOpenOrigin | undefined;
  } | null>(null);
  const choosingRef = useRef(choosing);
  useEffect(() => {
    choosingRef.current = choosing;
  }, [choosing]);
  const moveBot = useBotScopeMove(
    client?.capabilities.bots === true ? client.bots : undefined,
  );
  const onOpenBotRow = useCallback(
    (botId: string, origin?: BotOpenOrigin): void => {
      const bot =
        raw.status === 'ready'
          ? raw.bots.find((candidate) => candidate.botId === botId)
          : undefined;
      if (
        bot !== undefined &&
        moveBot !== null &&
        needsBotScopeChoice(botsScope.viewOf(bot), botsScope)
      ) {
        setChoosing({ bot, origin });
        return;
      }
      onOpenBot(botId, origin);
    },
    [botsScope, moveBot, onOpenBot, raw],
  );
  // A row's cog and its menu's Settings open the same settings as the Bot
  // page header's gear (CAN-7405), on the docked page. Main refuses a Bot
  // archived or deleted since the row rendered.
  const onOpenBotSettings = useCallback((botId: string): void => {
    useAppAdvisorStore.getState().openBot(botId, {
      docked: true,
      openSettings: true,
    });
  }, []);
  // CAN-9525: Share opens the dialog only; the person confirms in it.
  const onShareBot = useCallback((botId: string): void => {
    useBotShareDialogStore.getState().open(botId);
  }, []);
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
  // The Bot page's Conversations offers Migrate into a Bot on the
  // Orchestrator's conversations; this section owns the migration's dialog.
  const migrateAvailable = visible && migration.available;
  useEffect(() => {
    if (!migrateAvailable) return undefined;
    setBotConversationsMigrate(resumeMigration);
    return (): void => setBotConversationsMigrate(null);
  }, [migrateAvailable, resumeMigration]);
  // CAN-9818: the organization's suggestions the member hasn't added. None in
  // a window that controls another computer: the Bots here are that
  // computer's, which serves its suggestions to browsers only (CAN-9877).
  const suggestions = useDesktopSuggestedBots(
    visible && !isRemoteWindow(),
    snapshot,
  );
  // + opens the conversational New Bot setup (CAN-10617).
  const onNewBot = useCallback((): void => startNewBotDraft(), []);
  const draftRow = useMemo(
    () =>
      setup.kind === 'chat' && setup.botId === null
        ? {
            title: setup.named ? setup.name : NEW_BOT_COPY.newBot,
            ...(setup.named ? { glyph: setup.glyph } : {}),
            selected: true,
            // The draft is already open: its row is the selection.
            onOpen: (): void => {},
          }
        : undefined,
    [setup],
  );
  const onCollapsedChange = useCallback((next: boolean): void => {
    void desktopSidebarSectionsStore.setSectionCollapsed('bots', next);
  }, []);
  // A migration main still holds is listed under the Orchestrator's row
  // until it finishes, even once its task left the Orchestrator's
  // conversations (CAN-9556 Rule P). Migrate into a Bot itself is offered on
  // those conversations in the Bot page's Conversations.
  const renderBotNotices = useCallback(
    (botId: string): ReactNode =>
      botId === APP_ADVISOR_BOT_ID && pendingMigrations.length > 0 ? (
        <LegacyTaskMigrationPendingEntries
          pending={pendingMigrations}
          onResume={resumeMigration}
        />
      ) : null,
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
            // A pause under way finishes, then hides; it isn't cancelled.
            if (!hiding.busy) setHiding(null);
          }}
        />
      )}
      {choosing === null || moveBot === null ? null : (
        <DesktopChooseBotScopeDialog
          bot={choosing.bot}
          scope={botsScope}
          onConfirm={async (target): Promise<boolean> => {
            const { bot, origin } = choosing;
            const ok = await moveBot(bot, target);
            // The dialog can't close while the move runs, so it still
            // asks about this Bot; check anyway before opening it.
            if (ok && choosingRef.current?.bot.botId === bot.botId) {
              setChoosing(null);
              onOpenBot(bot.botId, origin);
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
