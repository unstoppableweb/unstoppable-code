import { useCallback, useEffect, useMemo, useState, type JSX } from 'react';
import { useOptionalCanopyClient } from '@canopy/app-state/CanopyClientProvider';
import {
  useBotArchive,
  newBotAvailable,
  useBotArchiveRequest,
  useSharedBotsSnapshot,
  type BotArchiveControls,
} from '@canopy/app-state/bots';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import {
  BotsListPage,
  type BotFactsSlot,
  type BotArchiveStopSharing,
  type BotsListProject,
} from '@canopy/ui-app/bots';
import { EMPTY_WORKFLOW_LIBRARY_FILTERS } from '@canopy/ui-app/workflows';
import { useAutomationScope } from '@/hooks/useAutomationScope';
import { useBotWorkflowCounts } from '@/hooks/useBotWorkflowCounts';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import { useLiveShareViewerStore } from '@/live-share/live-share-viewer-store';
import { useBotsListFocusStore } from '@/stores/botsListFocusStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useWorkflowsViewStore } from '@/stores/workflowsViewStore';
import { useBotShareRead } from '@/components/bots/useBotShareRead';
import { PageContent } from '../shared/PageContent';
import { PageTitlebar } from '../shared/PageTitlebar';
import {
  startNewBotDraft,
  startNewBotDraftFromTemplate,
  useNewBotSetupActive,
} from '@/stores/newBotSetupStore';
import { useDesktopNewBotTemplates } from '@/lib/bots/new-bot-template-telemetry';
import { DesktopBotFacts } from '@/components/bots/DesktopBotFacts';
import { useDesktopBotsScope } from '@/components/bots/useDesktopBotsScope';
import { useBotPinProjects } from '@/components/bots/useBotPinProjects';

/** Clears a sidebar row's Archive request once the list has read it. */
const clearArchiveRequest = (): void =>
  useBotsListFocusStore.getState().requestArchive(null);

/**
 * The desktop Bots list (BOTS-08): every Bot in the registry as one table,
 * with each Bot's setup facts read as its empty chat reads them. Reachable
 * only while the Bots Labs experiment is on (the page gate). The default
 * Bot opens the Orchestrator as its sidebar row does;
 * an active custom Bot opens its Primary chat in the same Bot renderer
 * (BOTS-09). New Bot opens the conversational setup (CAN-10611).
 */
export function BotsPage(): JSX.Element {
  // CAN-10683: the Bots of the selected context, pins read in each scope.
  const { snapshot, filter: scope } = useDesktopBotsScope(
    useSharedBotsSnapshot(),
  );
  const { projectsInContext } = useAutomationScope();
  const projects = useMemo(
    (): BotsListProject[] =>
      projectsInContext.map((project) => ({
        id: project.id,
        name: project.name,
      })),
    [projectsInContext],
  );
  const focusBotId = useBotsListFocusStore((state) => state.focusBotId);
  const focusRequest = useBotsListFocusStore((state) => state.focusRequest);
  // The focus marks the Bot a sidebar row opened the list for, once.
  useEffect(() => (): void => useBotsListFocusStore.getState().focus(null), []);
  const client = useOptionalCanopyClient();
  const archive = useBotArchive(
    client?.capabilities.bots === true ? client.bots : undefined,
    snapshot,
  );
  // A sidebar row's Archive opens this list and asks for the confirmation
  // here, where the archive's progress shows (BOTS-56).
  const archiveBotId = useBotsListFocusStore((state) => state.archiveBotId);
  const { archive: archiveWithShare, stopSharing: archiveStopSharing } =
    useArchiveStopSharing(archive);
  // Through the share wrapper: no other Bot's confirm while a stop runs.
  useBotArchiveRequest(
    archiveWithShare,
    snapshot,
    archiveBotId,
    clearArchiveRequest,
  );
  // BOTS-09: an active custom Bot opens its Primary chat in the one Bot
  // renderer; an archiving or archived one does not open.
  const canOpenBot = useCallback(
    (botId: string): boolean =>
      botId === APP_ADVISOR_BOT_ID ||
      (snapshot.status === 'ready' &&
        snapshot.bots.some(
          (bot) =>
            bot.botId === botId &&
            bot.kind === 'custom' &&
            bot.archive === undefined,
        )),
    [snapshot],
  );
  const onOpenBot = useCallback(
    (botId: string): void => {
      if (botId !== APP_ADVISOR_BOT_ID) {
        if (canOpenBot(botId))
          useAppAdvisorStore.getState().openBot(botId, { docked: true });
        return;
      }
      useAppAdvisorStore.getState().openDocked({ botId: APP_ADVISOR_BOT_ID });
    },
    [canOpenBot],
  );
  const workflowCounts = useBotWorkflowCounts();
  // BOTS-15: a Bot's count opens the Library on just that Bot's workflows,
  // so the list there matches the count.
  const onOpenBotWorkflows = useCallback((botId: string): void => {
    useWorkflowsViewStore
      .getState()
      .setLibraryFilters({ ...EMPTY_WORKFLOW_LIBRARY_FILTERS, bot: botId });
    useNavigationStore.getState().navigate('workflows-library');
  }, []);
  const { templates } = useDesktopNewBotTemplates();
  // Pins name every project the window knows, as the Bot's empty chat does.
  const { all: pinProjects } = useBotPinProjects();
  const withFacts = useCallback<BotFactsSlot>(
    (bot, isDefault, render) => (
      <DesktopBotFacts
        bot={bot}
        isDefault={isDefault}
        projects={pinProjects}
        render={render}
      />
    ),
    [pinProjects],
  );

  // App keeps pages mounted, hidden, under the docked Orchestrator, the New
  // Bot setup and a live share; the list's in-page views take Escape only
  // while shown.
  const orchestratorDocked = useAppAdvisorStore(
    (state) => state.open && state.layout === 'docked',
  );
  const setupShown = useNewBotSetupActive();
  const liveShareOpen = useLiveShareViewerStore(
    (state) => state.openGrantId !== null,
  );
  const active = !orchestratorDocked && !setupShown && !liveShareOpen;
  const canCreate = newBotAvailable(
    client?.capabilities.bots === true ? client.bots : undefined,
    snapshot,
  );
  return (
    <section
      className="page-scroll-gutter h-full overflow-auto"
      data-testid="page-bots"
    >
      <PageTitlebar />
      <PageContent>
        <BotsListPage
          snapshot={snapshot}
          projects={projects}
          {...(scope === undefined ? {} : { scope })}
          onOpenBot={onOpenBot}
          canOpenBot={canOpenBot}
          focusBotId={focusBotId}
          focusRequest={focusRequest}
          archive={archiveWithShare}
          {...(archiveStopSharing === undefined ? {} : { archiveStopSharing })}
          workflowCounts={workflowCounts}
          onOpenBotWorkflows={onOpenBotWorkflows}
          withFacts={withFacts}
          active={active}
          {...(canCreate
            ? {
                onNewBot: startNewBotDraft,
                templates,
                onPickTemplate: startNewBotDraftFromTemplate,
              }
            : {})}
        />
      </PageContent>
    </section>
  );
}

/**
 * CAN-9525: archiving a shared Bot asks "stop sharing too?", ticked by
 * default. CAN-9988: main stops the share itself, in the Bot's share queue,
 * right before it archives; the confirm only sends the person's choice. A
 * Bot not shown as shared is sent ticked too, so a share made after the
 * confirm opened is still stopped. If the share can't be stopped, nothing
 * is archived and main's sentence shows; when it couldn't be read or
 * confirmed gone, Archive anyway archives and leaves the share as it is. A
 * retry after a failed archive keeps the person's choice.
 */
function useArchiveStopSharing(archive: BotArchiveControls): {
  archive: BotArchiveControls;
  stopSharing: BotArchiveStopSharing | undefined;
} {
  // The Bot whose Archive is asked for: at the confirm, and again after a
  // failed archive, whose retry is another confirm.
  const confirmingBotId =
    archive.view?.phase === 'confirm' || archive.view?.phase === 'failed'
      ? archive.view.bot.botId
      : null;
  const { reading, offer } = useBotShareRead(confirmingBotId);
  const forgetOffered =
    archive.view?.phase === 'failed' &&
    archive.view.reason === 'share_unconfirmed';
  // The person's "stop sharing too?" choice, for the Bot it was made on. It
  // lasts through a failed archive and its retry; each new Archive request
  // starts ticked.
  const [unticked, setUnticked] = useState<string | null>(null);
  const checked = confirmingBotId !== null && unticked !== confirmingBotId;
  const { confirm, request } = archive;
  const confirmWithShare = useCallback((): void => {
    // While the archive runs, confirm does nothing.
    if (confirmingBotId === null) {
      confirm();
      return;
    }
    if (reading) return;
    confirm(checked && !forgetOffered);
  }, [checked, confirm, confirmingBotId, forgetOffered, reading]);
  const wrapped = useMemo(
    (): BotArchiveControls => ({
      ...archive,
      confirm: confirmWithShare,
      request: (bot): void => {
        // A running archive refuses a new request and keeps its choice.
        if (archive.view?.phase === 'running') return;
        setUnticked(null);
        request(bot);
      },
    }),
    [archive, confirmWithShare, request],
  );
  const stopSharing = useMemo(
    (): BotArchiveStopSharing | undefined =>
      confirmingBotId === null
        ? undefined
        : {
            botId: confirmingBotId,
            reading,
            offer,
            checked,
            forgetOffered,
            onCheckedChange: (next): void =>
              setUnticked(next ? null : confirmingBotId),
          },
    [checked, confirmingBotId, forgetOffered, offer, reading],
  );
  return { archive: wrapped, stopSharing };
}
