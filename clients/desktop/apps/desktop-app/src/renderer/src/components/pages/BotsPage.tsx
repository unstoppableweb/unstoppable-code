import { useCallback, useEffect, useMemo, useState, type JSX } from 'react';
import { useOptionalCanopyClient } from '@canopy/app-state/CanopyClientProvider';
import {
  useBotArchive,
  useBotArchiveRequest,
  useNewBotDialog,
  useSharedBotsSnapshot,
  type BotArchiveControls,
} from '@canopy/app-state/bots';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import {
  BotsListPage,
  NewBotDialog,
  type BotArchiveStopSharing,
  type BotsListProject,
} from '@canopy/ui-app/bots';
import { EMPTY_WORKFLOW_LIBRARY_FILTERS } from '@canopy/ui-app/workflows';
import { useAutomationScope } from '@/hooks/useAutomationScope';
import { useBotWorkflowCounts } from '@/hooks/useBotWorkflowCounts';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import { useBotsListFocusStore } from '@/stores/botsListFocusStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useWorkflowsViewStore } from '@/stores/workflowsViewStore';
import { useBotShareRead } from '@/components/bots/useBotShareRead';
import { PageContent } from '../shared/PageContent';
import { PageTitlebar } from '../shared/PageTitlebar';
import { generateDesktopBotAvatar } from '@/lib/bots/desktop-bots-client';
import { useDesktopNewBotTemplates } from '@/lib/bots/new-bot-template-telemetry';
import { startNewBotDraft } from '@/stores/newBotSetupStore';

/** Clears a sidebar row's Archive request once the list has read it. */
const clearArchiveRequest = (): void =>
  useBotsListFocusStore.getState().requestArchive(null);

/**
 * The desktop Bots list (BOTS-08): every Bot in the registry, grouped into
 * the default Bot, global Bots and Bots pinned to projects in the current
 * context. Reachable only while the Bots Labs experiment is on (the page
 * gate). The default Bot opens the Orchestrator as its sidebar row does;
 * an active custom Bot opens its Primary chat in the same Bot renderer
 * (BOTS-09). New Bot (BOTS-26) opens the dialog here and opens the Bot once
 * created.
 */
export function BotsPage(): JSX.Element {
  const snapshot = useSharedBotsSnapshot();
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
  const templates = useDesktopNewBotTemplates();
  // The new Bot opens at once, before this window's snapshot lists it.
  const newBot = useNewBotDialog(
    client?.capabilities.bots === true ? client.bots : undefined,
    snapshot,
    {
      onCreated: (bot) =>
        useAppAdvisorStore.getState().openBot(bot.botId, { docked: true }),
      onCreatedFromTemplate: templates.onCreatedFromTemplate,
    },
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
          onOpenBot={onOpenBot}
          canOpenBot={canOpenBot}
          focusBotId={focusBotId}
          archive={archiveWithShare}
          {...(archiveStopSharing === undefined ? {} : { archiveStopSharing })}
          workflowCounts={workflowCounts}
          onOpenBotWorkflows={onOpenBotWorkflows}
          // New Bot opens the conversational setup (CAN-10617); the dialog
          // stays, opened by nothing, until CAN-10611's B7 removes it.
          {...(newBot.available ? { onNewBot: startNewBotDraft } : {})}
        />
        <NewBotDialog
          dialog={newBot}
          projects={projects}
          generateAvatar={generateDesktopBotAvatar}
          showSuggestedTriggers={templates.showSuggestedTriggers}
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
