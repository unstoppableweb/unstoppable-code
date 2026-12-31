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

const clearArchiveRequest = (): void =>
  useBotsListFocusStore.getState().requestArchive(null);

export function BotsPage(): JSX.Element {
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
  useEffect(() => (): void => useBotsListFocusStore.getState().focus(null), []);
  const client = useOptionalCanopyClient();
  const archive = useBotArchive(
    client?.capabilities.bots === true ? client.bots : undefined,
    snapshot,
  );
  const archiveBotId = useBotsListFocusStore((state) => state.archiveBotId);
  const { archive: archiveWithShare, stopSharing: archiveStopSharing } =
    useArchiveStopSharing(archive);
  useBotArchiveRequest(
    archiveWithShare,
    snapshot,
    archiveBotId,
    clearArchiveRequest,
  );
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
  const onOpenBotWorkflows = useCallback((botId: string): void => {
    useWorkflowsViewStore
      .getState()
      .setLibraryFilters({ ...EMPTY_WORKFLOW_LIBRARY_FILTERS, bot: botId });
    useNavigationStore.getState().navigate('workflows-library');
  }, []);
  const { templates } = useDesktopNewBotTemplates();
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

function useArchiveStopSharing(archive: BotArchiveControls): {
  archive: BotArchiveControls;
  stopSharing: BotArchiveStopSharing | undefined;
} {
  const confirmingBotId =
    archive.view?.phase === 'confirm' || archive.view?.phase === 'failed'
      ? archive.view.bot.botId
      : null;
  const { reading, offer } = useBotShareRead(confirmingBotId);
  const forgetOffered =
    archive.view?.phase === 'failed' &&
    archive.view.reason === 'share_unconfirmed';
  const [unticked, setUnticked] = useState<string | null>(null);
  const checked = confirmingBotId !== null && unticked !== confirmingBotId;
  const { confirm, request } = archive;
  const confirmWithShare = useCallback((): void => {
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
