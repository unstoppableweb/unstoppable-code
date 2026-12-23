import type { JSX } from 'react';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import { WorktreeActivityProvider } from '@canopy/ui-app';
import { useOrchestratorName } from '@canopy/ui-app/orchestrator/OrchestratorName';
import { OrchestratorGlyph } from '@canopy/ui-app/orchestrator/OrchestratorGlyph';
import {
  ActivityActionRow,
  ActivityCardItem,
  BotGlyph,
} from '@canopy/ui-shared/components';
import {
  AppAdvisorIcon,
  ArchiveBoxIcon,
  SettingsIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { DesktopBotModeControl } from '@/components/bots/DesktopBotModeControl';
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
import { appAdvisorTitlebarCornerWidthCss } from './AppAdvisorTitlebarCorner';

interface AppAdvisorPanelGridProps extends PanelGridSurfaceProps {
  reserveCorner: boolean;
  onOpenSettings: () => void;
}

/** The live chat renderer owns the grid and all actions scoped to its current entry. */
export function AppAdvisorPanelGrid({
  reserveCorner,
  onOpenSettings,
  ...grid
}: AppAdvisorPanelGridProps): JSX.Element {
  const { projectId, worktreeId } = grid;
  const bot = useActiveCustomBot();
  const orchestratorName = useOrchestratorName();
  const name = bot?.name ?? orchestratorName;
  const scope = { projectId, worktreeId };
  return (
    <WorktreeActivityProvider
      worktreeId={worktreeId}
      location="Local"
      branch=""
      folder={
        <ActivityCardItem
          icon={
            bot ? (
              <BotGlyph value={bot.glyph} size="xs" />
            ) : (
              <OrchestratorGlyph
                size="xs"
                fallback={<AppAdvisorIcon size={16} />}
              />
            )
          }
          label={<span className={REPLAY_MASK_CLASS}>{name}</span>}
          actions={
            <DesktopBotModeControl
              botId={bot?.botId ?? APP_ADVISOR_BOT_ID}
              botName={name}
            />
          }
        />
      }
      actions={
        <>
          <OpenDropdown {...scope} card />
          <TerminalActivityAction {...scope} />
          <ArchivedChatsControl scope={scope} />
          <ActivityActionRow
            icon={<ArchiveBoxIcon />}
            label="Archived and deleted"
            testId="app-advisor-dock-archived"
            onClick={() =>
              useArchivedContainersStore.getState().openOverview(projectId)
            }
          />
          <ActivityActionRow
            icon={<SettingsIcon />}
            label={bot ? 'Bot settings' : `${ORCHESTRATOR_LABEL} settings`}
            testId="app-advisor-dock-settings"
            onClick={onOpenSettings}
          />
        </>
      }
    >
      <WorkspaceLayoutControls
        {...scope}
        leading={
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
        }
      >
        <PanelGridSurface {...grid} />
      </WorkspaceLayoutControls>
    </WorktreeActivityProvider>
  );
}
