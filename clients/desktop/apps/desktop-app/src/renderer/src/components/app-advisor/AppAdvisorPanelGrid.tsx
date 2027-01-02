import type { JSX } from 'react';
import { settingsRouteToPath } from '@canopy/protocol/settings';
import { openAuthenticatedCloudPage } from '@/lib/openAuthenticatedCloudPage';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import {
  APP_ADVISOR_BOT_ID,
  botIdForProjectId,
} from '@canopy/protocol/chat-targets';
import { useOrchestratorArchive } from './AppAdvisorSidebarEntries';
import { WorktreeActivityProvider } from '@canopy/ui-app';
import { useOrchestratorName } from '@canopy/ui-app/orchestrator/OrchestratorName';
import { OrchestratorGlyph } from '@canopy/ui-app/orchestrator/OrchestratorGlyph';
import { ActivityActionRow, BotGlyph } from '@canopy/ui-shared/components';
import {
  AppAdvisorIcon,
  ArchiveBoxIcon,
} from '@canopy/ui-shared/icons/AppIcons';

import { BotActivityHeader } from '@canopy/ui-app/bots/work';
import { DesktopBotWorkProvider } from '@/components/bots/DesktopBotWork';
import { BotShareDialogHost } from '@/components/bots/share/BotShareDialogHost';
import { useBotShareDialogStore } from '@/stores/botShareDialogStore';
import { useActiveCustomBot } from '@/components/bots/useBotWorkspace';
import { ArchivedChatsControl } from '@/components/chat/ArchivedChatsControl';
import {
  PanelGridSurface,
  type PanelGridSurfaceProps,
} from '@/components/panels/PanelGridSurface';
import {
  TerminalActivityAction,
  WorkspaceLayoutControls,
} from '@/components/panels/WorkspaceLayoutControls';
import { shouldReserveSidebarTrafficLightRegion } from '@/components/sidebar-layout';
import { OpenDropdown } from '@/components/worktree/OpenDropdown';
import { localPlatform } from '@/lib/local-platform';
import { useArchivedContainersStore } from '@/stores/archivedContainersStore';
import { useActivitySectionRevealStore } from '@/stores/activitySectionRevealStore';
import { makeWorktreePanelKey } from '@/stores/panelLayoutStore';
import { appAdvisorTitlebarCornerWidthCss } from './AppAdvisorTitlebarCorner';

function openBotAccountSettings(): void {
  openAuthenticatedCloudPage(
    settingsRouteToPath({ scope: 'account', page: 'account' }),
  );
}

export function AppAdvisorTitlebarSpacer({
  reserveCorner,
}: {
  reserveCorner: boolean;
}): JSX.Element {
  return (
    <div
      className="electron-drag shrink-0 self-stretch"
      data-testid="page-titlebar-spacer"
      style={{
        width: reserveCorner
          ? appAdvisorTitlebarCornerWidthCss(
              shouldReserveSidebarTrafficLightRegion(localPlatform()),
            )
          : 0,
      }}
    />
  );
}

interface AppAdvisorPanelGridProps extends PanelGridSurfaceProps {
  reserveCorner: boolean;
  onOpenSettings: () => void;
}

export function AppAdvisorPanelGrid({
  reserveCorner,
  onOpenSettings,
  ...grid
}: AppAdvisorPanelGridProps): JSX.Element {
  const { projectId, worktreeId } = grid;
  const expandRequest = useActivitySectionRevealStore(
    (state) =>
      state.expandRequests[makeWorktreePanelKey(projectId, worktreeId)]?.[
        'bot-work'
      ],
  );
  const bot = useActiveCustomBot();
  const botsOn = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const orchestratorName = useOrchestratorName();
  const name = bot?.name ?? orchestratorName;
  const scope = { projectId, worktreeId };
  const archive = useOrchestratorArchive(projectId, worktreeId);
  const botId = botIdForProjectId(projectId) ?? APP_ADVISOR_BOT_ID;
  const header = (
    <BotActivityHeader
      testIdPrefix="app-advisor-dock"
      name={name}
      glyph={
        bot ? (
          <BotGlyph value={bot.glyph} botId={botId} size="xs" />
        ) : (
          <OrchestratorGlyph
            size="xs"
            fallback={<AppAdvisorIcon size={16} />}
          />
        )
      }
      {...(bot
        ? {
            onShare: (): void => {
              useBotShareDialogStore.getState().open(bot.botId);
            },
          }
        : {})}
      settingsLabel={
        bot || botsOn ? 'Bot settings' : ORCHESTRATOR_LABEL + ' settings'
      }
      onSettings={onOpenSettings}
    />
  );
  return (
    <DesktopBotWorkProvider key={botId} botId={botId}>
      {(work) => (
        <WorktreeActivityProvider
          worktreeId={worktreeId}
          location="Local"
          branch=""
          botActivity={{
            header,
            ...(work ? { work: { ...work, expandRequest } } : {}),
          }}
          actions={
            <>
              <OpenDropdown {...scope} card />
              <TerminalActivityAction {...scope} />
              <ArchivedChatsControl scope={scope} />
              {archive?.action}
              <ActivityActionRow
                icon={<ArchiveBoxIcon />}
                label="Archived and deleted"
                testId="app-advisor-dock-archived"
                onClick={() =>
                  useArchivedContainersStore.getState().openOverview(projectId)
                }
              />
            </>
          }
        >
          <WorkspaceLayoutControls
            {...scope}
            leading={<AppAdvisorTitlebarSpacer reserveCorner={reserveCorner} />}
          >
            <PanelGridSurface {...grid} />
          </WorkspaceLayoutControls>
          {archive?.dialog}
          {bot && <BotShareDialogHost openAccount={openBotAccountSettings} />}
        </WorktreeActivityProvider>
      )}
    </DesktopBotWorkProvider>
  );
}
