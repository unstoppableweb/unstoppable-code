import { useCallback, useEffect, useMemo, useState, type JSX } from 'react';
import { useOptionalCanopyClient } from '@canopy/app-state/CanopyClientProvider';
import {
  canArchiveBot,
  useBotArchive,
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
import { useStopSharingFirst } from '@/components/bots/useStopSharingFirst';
import { PageContent } from '../shared/PageContent';
import { PageTitlebar } from '../shared/PageTitlebar';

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
  const { request } = archiveWithShare;
  useEffect(() => {
    if (archiveBotId === null || snapshot.status !== 'ready') return;
    useBotsListFocusStore.getState().requestArchive(null);
    const bot = snapshot.bots.find((row) => row.botId === archiveBotId);
    if (bot !== undefined && canArchiveBot(bot)) request(bot);
  }, [archiveBotId, request, snapshot]);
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
  // The new Bot opens at once, before this window's snapshot lists it.
  const newBot = useNewBotDialog(
    client?.capabilities.bots === true ? client.bots : undefined,
    snapshot,
    {
      onCreated: (bot) =>
        useAppAdvisorStore.getState().openBot(bot.botId, { docked: true }),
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
          {...(newBot.available ? { onNewBot: newBot.open } : {})}
        />
        <NewBotDialog dialog={newBot} projects={projects} />
      </PageContent>
    </section>
  );
}

/**
 * CAN-9525: archiving a shared Bot asks "stop sharing too?", ticked by
 * default. Ticked, the share stops first and the archive follows; if the
 * share can't be stopped, nothing is archived. Unticked, the archive runs
 * and the share stays. Archive waits while the share state is read; a Bot
 * whose state couldn't be read is offered the stop too. While a stop runs,
 * Archive, Cancel and another Bot's Archive wait (`useStopSharingFirst`).
 * Rule N (a″): unless the person unticked it, Archive always goes through
 * the stop guard, which reads the share record again: a share made after
 * the confirm opened (the box not shown yet, so still ticked) is stopped
 * first, and no share archives at once. A retry after a failed archive
 * keeps the person's choice and goes through the guard the same way: the
 * Bot may have been shared again since.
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
  const {
    reading,
    offer,
    stopping,
    error,
    forgetOffered,
    clearError,
    stopThen,
  } = useStopSharingFirst(confirmingBotId);
  // The person's "stop sharing too?" choice, for the Bot it was made on. It
  // lasts through a failed archive and its retry; each new Archive request
  // starts ticked.
  const [unticked, setUnticked] = useState<string | null>(null);
  const checked = confirmingBotId !== null && unticked !== confirmingBotId;
  const { confirm, close, request } = archive;
  const confirmWithShare = useCallback((): void => {
    if (stopping) return;
    // While the archive runs, confirm does nothing.
    if (confirmingBotId === null) {
      confirm();
      return;
    }
    if (reading) return;
    if (!checked) {
      confirm();
      return;
    }
    stopThen(confirmingBotId, confirm);
  }, [checked, confirm, confirmingBotId, reading, stopThen, stopping]);
  const wrapped = useMemo(
    (): BotArchiveControls => ({
      ...archive,
      confirm: confirmWithShare,
      close: (): void => {
        if (stopping) return;
        clearError();
        close();
      },
      request: (bot): void => {
        // A running archive refuses a new request and keeps its choice.
        if (stopping || archive.view?.phase === 'running') return;
        setUnticked(null);
        request(bot);
      },
    }),
    [archive, clearError, close, confirmWithShare, request, stopping],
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
            stopping,
            error,
            forgetOffered,
            onCheckedChange: (next): void => {
              clearError();
              setUnticked(next ? null : confirmingBotId);
            },
          },
    [
      checked,
      clearError,
      confirmingBotId,
      error,
      forgetOffered,
      offer,
      reading,
      stopping,
    ],
  );
  return { archive: wrapped, stopSharing };
}
