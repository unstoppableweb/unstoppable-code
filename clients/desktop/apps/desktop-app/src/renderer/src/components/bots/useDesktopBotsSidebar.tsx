/**
 * The shared Bots section in the desktop sidebar (BOTS-08). While the `bots`
 * Labs experiment is on and the registry has loaded, the section replaces
 * the Orchestrator nav row (decision D1): the default Bot is its first row
 * unless the person pins another above it, and each Bot's chats list under
 * its row (the Orchestrator's, and a custom Bot's Tasks, CAN-8614). Its rows carry the person's placement menus (Pin to top,
 * Pin to project, Hide from sidebar), written through the registry; the
 * header's ••• lists hidden Bots. Hide from sidebar hides the row only: the
 * Bot keeps running. Archive (BOTS-56) opens the Bots list to confirm it.
 * The header's **+** opens New Bot (BOTS-26) over the current page and opens
 * the Bot once created. Off, the sidebar is exactly as before.
 */
import { useCallback, useMemo, useState, type ReactNode } from 'react';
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
import { APP_ADVISOR_BOT_ID, isBotId } from '@canopy/protocol/chat-targets';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import {
  BotsSidebarSection,
  NewBotDialog,
  type BotOpenOrigin,
  type BotRowStatus,
  type BotsMenuProject,
} from '@canopy/ui-app/bots';
import type { CoworkWorkEntryMeta } from '@canopy/desktop-shared/types';
import {
  AppAdvisorSidebarEntries,
  BotSidebarEntries,
} from '@/components/app-advisor/AppAdvisorSidebarEntries';
import { useAutomationScope } from '@/hooks/useAutomationScope';
import { useBotsListFocusStore } from '@/stores/botsListFocusStore';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import { useSidebarStore } from '@/stores/sidebarStore';
import { openBotFromSidebar } from './openBot';
import { useShownCustomBot } from './useBotWorkspace';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';

const NO_STATUS: BotRowStatus = {};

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
  /** The Orchestrator page experiment lists its chats under its row. */
  readonly orchestratorPageEnabled: boolean;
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
    orchestratorPageEnabled,
    onOpenAppAdvisor,
  } = input;

  const showChats = orchestratorPageEnabled && appAdvisorEntries.length > 0;
  // The custom Bot the Bot renderer shows carries the selection (BOTS-09).
  const shownCustomBot = useShownCustomBot();
  const shownCustomBotId =
    appAdvisorOpen && shownCustomBot !== null ? shownCustomBot.botId : null;
  const [openedFrom, setOpenedFrom] = useState<{
    readonly botId: string;
    readonly pinnedProjectId: string;
  } | null>(null);
  // Docked, a listed chat that is active carries the selection, as it did
  // under the nav row; otherwise the default Bot's row is selected while
  // the Orchestrator is open.
  const selectedBotId = useMemo((): string | null => {
    if (shownCustomBotId !== null) return shownCustomBotId;
    if (appAdvisorDocked) {
      const chatSelected =
        showChats &&
        !collapsed &&
        appAdvisorEntries.some((entry) => entry.id === appAdvisorActiveEntryId);
      return chatSelected ? null : APP_ADVISOR_BOT_ID;
    }
    return appAdvisorOpen ? APP_ADVISOR_BOT_ID : null;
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
    }),
    [appAdvisorThinking, appAdvisorUnread],
  );
  const statusFor = useCallback(
    (botId: string): BotRowStatus =>
      botId === APP_ADVISOR_BOT_ID ? defaultStatus : NO_STATUS,
    [defaultStatus],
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
              docked: orchestratorPageEnabled,
              ...(contextProjectId === undefined ? {} : { contextProjectId }),
            }),
        },
        origin,
      );
    },
    [onOpenAppAdvisor, orchestratorPageEnabled],
  );
  // A row's cog and its menu's Settings open the same settings as the Bot
  // page header's gear (CAN-7405), on the page when it docks, otherwise in
  // the window as it is placed. Main refuses a Bot archived or deleted
  // since the row rendered.
  const onOpenBotSettings = useCallback(
    (botId: string): void => {
      useAppAdvisorStore.getState().openBot(botId, {
        docked: orchestratorPageEnabled,
        openSettings: true,
      });
    },
    [orchestratorPageEnabled],
  );
  const newBot = useNewBotDialog(
    client?.capabilities.bots === true ? client.bots : undefined,
    snapshot,
    { onCreated: (bot) => onOpenBot(bot.botId) },
  );
  const { open: openNewBot } = newBot;
  const onNewBot = useCallback((): void => openNewBot(), [openNewBot]);
  const onCollapsedChange = useCallback((next: boolean): void => {
    useSidebarStore.getState().setOrchestratorCollapsed(next);
  }, []);
  // Every Bot's row lists its chats on the one child-row path: the
  // Orchestrator's, already loaded for the sidebar, and a custom Bot's from
  // its own workspace (CAN-8614).
  const renderBotChildren = useCallback(
    (botId: string): ReactNode => {
      if (botId === APP_ADVISOR_BOT_ID)
        return showChats ? (
          <AppAdvisorSidebarEntries
            entries={appAdvisorEntries}
            docked={appAdvisorDocked}
          />
        ) : null;
      return orchestratorPageEnabled && isBotId(botId) ? (
        <BotSidebarEntries
          botId={botId}
          docked={appAdvisorDocked && shownCustomBotId === botId}
        />
      ) : null;
    },
    [
      appAdvisorDocked,
      appAdvisorEntries,
      orchestratorPageEnabled,
      shownCustomBotId,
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
        statusFor={statusFor}
        renderBotChildren={renderBotChildren}
        actions={actions}
        projects={projects}
        writeFailure={writeFailure}
        onDismissWriteFailure={dismissWriteFailure}
        {...(newBot.available ? { onNewBot } : {})}
      />
      <NewBotDialog dialog={newBot} projects={projects} />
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
