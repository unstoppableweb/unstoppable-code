import { useCallback, useEffect, useMemo, type JSX } from 'react';
import { useOptionalCanopyClient } from '@canopy/app-state/CanopyClientProvider';
import {
  canArchiveBot,
  useBotArchive,
  useSharedBotsSnapshot,
} from '@canopy/app-state/bots';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import { BotsListPage, type BotsListProject } from '@canopy/ui-app/bots';
import { useAutomationScope } from '@/hooks/useAutomationScope';
import { dispatchAppAction } from '@/lib/app-actions/dispatcher';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import { useBotsListFocusStore } from '@/stores/botsListFocusStore';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import { ORCHESTRATOR_PAGE_EXPERIMENT_ID } from '@/lib/orchestratorPageExperiment';
import { PageContent } from '../shared/PageContent';
import { PageTitlebar } from '../shared/PageTitlebar';

/**
 * The desktop Bots list (BOTS-08): every Bot in the registry, grouped into
 * the default Bot, global Bots and Bots pinned to projects in the current
 * context. Reachable only while the Bots Labs experiment is on (the page
 * gate). The default Bot opens the Orchestrator as its sidebar row does;
 * an active custom Bot opens its Primary chat in the same Bot renderer
 * (BOTS-09).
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
  const { request } = archive;
  useEffect(() => {
    if (archiveBotId === null || snapshot.status !== 'ready') return;
    useBotsListFocusStore.getState().requestArchive(null);
    const bot = snapshot.bots.find((row) => row.botId === archiveBotId);
    if (bot !== undefined && canArchiveBot(bot)) request(bot);
  }, [archiveBotId, request, snapshot]);
  const orchestratorPageEnabled = useLabsExperimentEnabled(
    ORCHESTRATOR_PAGE_EXPERIMENT_ID,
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
          useAppAdvisorStore
            .getState()
            .openBot(botId, { docked: orchestratorPageEnabled });
        return;
      }
      if (orchestratorPageEnabled)
        useAppAdvisorStore.getState().openDocked({ botId: APP_ADVISOR_BOT_ID });
      else
        void dispatchAppAction({
          requestId: `ui-app_advisor.open-${Date.now()}`,
          source: 'ui',
          action: { type: 'app_advisor.open' },
        });
    },
    [orchestratorPageEnabled, canOpenBot],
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
          archive={archive}
        />
      </PageContent>
    </section>
  );
}
