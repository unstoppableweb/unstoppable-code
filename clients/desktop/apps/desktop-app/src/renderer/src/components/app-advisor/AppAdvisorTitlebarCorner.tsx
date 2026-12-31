import { OrchestratorNavControls } from '@canopy/ui-app/orchestrator/OrchestratorNavControls';
import { useOrchestratorName } from '@canopy/ui-app/orchestrator/OrchestratorName';
import { memo, useCallback, type JSX } from 'react';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { dismissPageLikeViewers } from '@/lib/dismissPageLikeViewers';
import {
  shouldReserveSidebarTrafficLightRegion,
  titlebarToggleLeadingCss,
  TITLEBAR_TOGGLE_FOOTPRINT_PX,
  TITLEBAR_TOGGLE_GAP_PX,
  withTrafficLightReserveCss,
} from '../sidebar-layout';
import { localPlatform } from '@/lib/local-platform';
import { useActiveCustomBot } from '@/components/bots/useBotWorkspace';

const CORNER_CONTROL_COUNT = 3;

const CORNER_TRAILING_PX = 8;

export function appAdvisorTitlebarCornerWidthCss(
  reserveTrafficLights: boolean,
): string {
  return withTrafficLightReserveCss(
    reserveTrafficLights,
    TITLEBAR_TOGGLE_GAP_PX +
      CORNER_CONTROL_COUNT * TITLEBAR_TOGGLE_FOOTPRINT_PX +
      CORNER_TRAILING_PX,
  );
}

export interface AppAdvisorTitlebarCornerProps {
  collapsed: boolean;
  onToggleCollapsed: () => void;
  onOpenSettings: () => void;
}

export const AppAdvisorTitlebarCorner = memo(function AppAdvisorTitlebarCorner({
  collapsed,
  onToggleCollapsed,
  onOpenSettings,
}: AppAdvisorTitlebarCornerProps): JSX.Element {
  const createWorkEntry = useStandaloneChatStore((s) => s.createWorkEntry);

  const handleNewEntry = useCallback((): void => {
    dismissPageLikeViewers();
    void createWorkEntry();
  }, [createWorkEntry]);

  const shownBot = useActiveCustomBot();
  const orchestratorName = useOrchestratorName();
  const platform: NodeJS.Platform = localPlatform();
  const leadingCss = titlebarToggleLeadingCss(
    shouldReserveSidebarTrafficLightRegion(platform),
  );

  return (
    <div
      className="absolute left-0 top-0 z-sticky flex h-10.75 items-center"
      data-testid="app-advisor-titlebar-corner"
    >
      <div
        className="electron-drag h-full shrink-0"
        style={{ width: leadingCss }}
      />
      <OrchestratorNavControls
        presentation="titlebar"
        collapsed={collapsed}
        onToggleCollapsed={onToggleCollapsed}
        onOpenSettings={onOpenSettings}
        settingsLabel={`${shownBot?.name ?? orchestratorName} settings`}
        onCreateWorkEntry={handleNewEntry}
      />
    </div>
  );
});
