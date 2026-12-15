/**
 * The shared Bots section in the desktop sidebar (BOTS-08). While the `bots`
 * Labs experiment is on and the registry has loaded, the section replaces
 * the Orchestrator nav row (decision D1): the default Bot is its first row
 * unless the person pins another above it. The Orchestrator's existing chats
 * list under its row exactly as under the nav row while Bots is off; its
 * row opens its Primary chat. Custom Bot rows list no Tasks; a custom Bot's
 * page holds its chats as tabs. Each Orchestrator chat row offers Archive,
 * run by the Orchestrator page that owns it (CAN-9018). Bot rows carry
 * the person's placement menus (Pin to top, Pin to project, Hide from
 * sidebar), written through the registry; the
 * header's ••• lists hidden Bots. Hide from sidebar hides the row only: the
 * Bot keeps running. Archive (BOTS-56) opens the Bots list to confirm it.
 * The header's **+** opens New Bot (BOTS-26) over the current page and opens
 * the Bot once created. Off, the sidebar is exactly as before.
 * Every row shows its Bot's working spinner and unread dot (CAN-8950). The
 * Orchestrator's row also shows a question any of its chats waits on, its
 * Primary's included (CAN-9517).
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { useShallow } from 'zustand/shallow';
import { useOptionalCanopyClient } from '@canopy/app-state/CanopyClientProvider';
import {
  deriveBotsSection,
  useBotsSidebarActions,
  useNewBotDialog,
  useSharedBotsSnapshot,
  type BotsSidebarActions,
} from '@canopy/app-state/bots';
import type { BotsSnapshot, BotsWriteFailureReason } from '@canopy/app-core';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import {
  APP_ADVISOR_BOT_ID,
  botIdForProjectId,
} from '@canopy/protocol/chat-targets';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import {
  BotsSidebarSection,
  MigrateToBotDialog,
  NewBotDialog,
  type BotOpenOrigin,
  type BotRowStatus,
  type BotsMenuProject,
} from '@canopy/ui-app/bots';
import type { CoworkWorkEntryMeta } from '@canopy/desktop-shared/types';
import {
  AppAdvisorSidebarEntries,
  refreshAppAdvisorSidebarEntries,
  useAppAdvisorEntryListRevision,
} from '@/components/app-advisor/AppAdvisorSidebarEntries';
import { CHATS_SECTION_VISIBLE_ENTRIES } from '@canopy/ui-app';
import { useAutomationScope } from '@/hooks/useAutomationScope';
import { useBotsListFocusStore } from '@/stores/botsListFocusStore';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import { useSidebarStore } from '@/stores/sidebarStore';
import { openBotFromSidebar } from './openBot';
import { LegacyTaskMigrationPendingEntries } from './LegacyTaskMigrationPendingEntries';
import { useLegacyTaskMigration } from './useLegacyTaskMigration';
import { useShownCustomBot } from './useBotWorkspace';
import { isRemoteWindow } from '@/client/relay-call';
import { useDesktopSuggestedBots } from './useDesktopSuggestedBots';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import { useBotOpeningStore } from '@/stores/botOpeningStore';
import {
  useChatSidebarStore,
  type ChatSidebarState,
} from '@/stores/chatSidebarStore';
import { useChatStore } from '@/stores/chatStore';
import { workEntryAwaitsQuestion } from '@/lib/bots/question-waiting';
import { useSeenBotChatRead } from '@/lib/bots/shown-bot-read';
import { useBotShareDialogStore } from '@/stores/botShareDialogStore';
import { useBotUpdatesStore } from '@/stores/botUpdatesStore';
import { BotShareDialogHost } from './share/BotShareDialogHost';
import { generateDesktopBotAvatar } from '@/lib/bots/desktop-bots-client';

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
  /** The Orchestrator's listed chats (`useAppAdvisorSidebarEntries`). */
  readonly appAdvisorEntries: readonly CoworkWorkEntryMeta[];
  readonly appAdvisorActiveEntryId: string | null;
  /** The Orchestrator page shows docked in this window. */
  readonly appAdvisorDocked: boolean;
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
  const snapshot = useSharedBotsSnapshot();
  const collapsed = useSidebarStore((s) => s.orchestratorCollapsed);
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
  const actions = useBotsSidebarActions(
    client?.capabilities.bots === true ? client.bots : undefined,
    snapshot,
    {
      onWriteFailed: setWriteFailure,
      onWriteSucceeded: () => setWriteFailure(null),
      onArchive,
    },
  );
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
    appAdvisorEntries,
    appAdvisorActiveEntryId,
    appAdvisorDocked,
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
  const [openedFrom, setOpenedFrom] = useState<{
    readonly botId: string;
    readonly pinnedProjectId: string;
  } | null>(null);
  const showChats = appAdvisorEntries.length > 0;
  // Docked, an Orchestrator chat listed under its row that is active carries
  // the selection, as under the nav row; otherwise (its Primary chat, or the
  // Orchestrator open elsewhere) the Orchestrator row is selected. A custom
  // Bot shown carries the selection on its own row.
  const selectedBotId = useMemo((): string | null => {
    if (shownCustomBotId !== null) return shownCustomBotId;
    if (!appAdvisorOpen) return null;
    if (appAdvisorDocked) {
      const chatSelected =
        showChats &&
        !collapsed &&
        appAdvisorEntries.some((entry) => entry.id === appAdvisorActiveEntryId);
      return chatSelected ? null : APP_ADVISOR_BOT_ID;
    }
    return APP_ADVISOR_BOT_ID;
  }, [
    appAdvisorActiveEntryId,
    appAdvisorDocked,
    appAdvisorEntries,
    appAdvisorOpen,
    collapsed,
    shownCustomBotId,
    showChats,
  ]);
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
  const statusFor = useCallback(
    (botId: string): BotRowStatus => {
      let status =
        botId === APP_ADVISOR_BOT_ID
          ? defaultStatus
          : (customStatuses.get(botId) ?? NO_STATUS);
      if (updates[botId]?.status === 'available')
        status = { ...status, updateAvailable: true };
      return botId === openingBotId ? { ...status, opening: true } : status;
    },
    [customStatuses, defaultStatus, openingBotId, updates],
  );
  const onOpenBot = useCallback(
    (botId: string, origin?: BotOpenOrigin): void => {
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
  const newBot = useNewBotDialog(
    client?.capabilities.bots === true ? client.bots : undefined,
    snapshot,
    { onCreated: (bot) => onOpenBot(bot.botId) },
  );
  const migration = useLegacyTaskMigration(newBot.available, snapshot, {
    onMigrated: (botId) => onOpenBot(botId),
    onSettled: refreshAppAdvisorSidebarEntries,
    listRevision: useAppAdvisorEntryListRevision(),
  });
  const onMigrate = migration.available ? migration.open : undefined;
  const { pending: pendingMigrations, open: resumeMigration } = migration;
  // CAN-9818: the organization's suggestions the member hasn't added. None in
  // a window that controls another computer: the Bots here are that
  // computer's, which serves its suggestions to browsers only (CAN-9877).
  const suggestions = useDesktopSuggestedBots(
    visible && !isRemoteWindow(),
    snapshot,
  );
  const { open: openNewBot } = newBot;
  const onNewBot = useCallback((): void => openNewBot(), [openNewBot]);
  const onCollapsedChange = useCallback((next: boolean): void => {
    useSidebarStore.getState().setOrchestratorCollapsed(next);
  }, []);
  // The Orchestrator's existing chats list under its row, as they do under
  // the nav row while Bots is off: the newest five, the rest behind More,
  // like the Chats section (CAN-9031). A migration main still holds is
  // listed above them, even once its task's row is gone (CAN-9556 Rule P).
  const renderBotChildren = useCallback(
    (botId: string): ReactNode =>
      botId === APP_ADVISOR_BOT_ID &&
      (showChats || pendingMigrations.length > 0) ? (
        <>
          <LegacyTaskMigrationPendingEntries
            pending={pendingMigrations}
            onResume={resumeMigration}
          />
          {showChats ? (
            <AppAdvisorSidebarEntries
              entries={appAdvisorEntries}
              docked={appAdvisorDocked}
              maxEntries={CHATS_SECTION_VISIBLE_ENTRIES}
              archiveOnHover
              {...(onMigrate === undefined ? {} : { onMigrate })}
            />
          ) : null}
        </>
      ) : null,
    [
      appAdvisorDocked,
      appAdvisorEntries,
      onMigrate,
      pendingMigrations,
      resumeMigration,
      showChats,
    ],
  );
  const section = visible ? (
    <>
      <BotsSidebarSection
        snapshot={snapshot}
        collapsed={collapsed}
        onCollapsedChange={onCollapsedChange}
        selectedBotId={selectedPinnedProjectId === null ? selectedBotId : null}
        onOpenBot={onOpenBot}
        onOpenBotsList={onOpenBotsList}
        onOpenBotSettings={onOpenBotSettings}
        onShareBot={onShareBot}
        statusFor={statusFor}
        renderBotChildren={renderBotChildren}
        actions={actions}
        projects={projects}
        writeFailure={writeFailure}
        onDismissWriteFailure={dismissWriteFailure}
        {...(newBot.available ? { onNewBot } : {})}
        {...(suggestions === undefined ? {} : { suggestions })}
      />
      <NewBotDialog
        dialog={newBot}
        projects={projects}
        generateAvatar={generateDesktopBotAvatar}
      />
      <BotShareDialogHost />
      <MigrateToBotDialog dialog={migration} projects={projects} />
    </>
  ) : null;
  return {
    visible,
    section,
    snapshot,
    selectedBotId,
    selectedPinnedProjectId,
    onOpenBot,
    onOpenBotSettings,
    statusFor,
    actions,
  };
}
