/**
 * App Advisor workspace top bar — the popout's cowork top-bar variant.
 * Left to right:
 *
 * - an animated corner spacer (`app-advisor-top-bar-corner`) that widens
 *   only while the nav is collapsed: it reserves the persistent
 *   {@link AppAdvisorTitlebarCorner} overlay's footprint (traffic lights +
 *   nav controls) inside this bar's own background/border, so this bar's
 *   controls start right after the overlay — the same pattern as the main
 *   window's `CollapsedTitlebarToggle` spacer. The overlay itself owns the
 *   nav-control buttons; this bar renders none of them;
 * - a static branded App Advisor title filling the middle (Electron drag
 *   region) — deliberately NOT a `projectsStore` lookup, the popout renderer
 *   never loads the projects list;
 * - pinned right, as in the cowork top bar: the archived-chats control,
 *   scoped to the active Work Entry's `(app-advisor, entryId)` chat unit, the
 *   "Open in" dropdown, the Activity button and the layout dropdown.
 *
 * New Chat lives in the panel tab strip's `+`, matching the worktree and
 * cowork top bars. The frame (fill, divider, 9px right edge) matches the
 * cowork bar too, and the window's inset layout clears both the same way.
 *
 * No `CollapsedTitlebarToggle` (the popout has no collapsible main-window
 * titlebar) and no PrStatusBar/git chrome.
 */
import { OrchestratorTopBar } from '@canopy/ui-app/orchestrator/OrchestratorTopBar';
import { BotGlyph } from '@canopy/ui-shared/components';
import { memo, type JSX } from 'react';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { OpenDropdown } from '@/components/worktree/OpenDropdown';
import { ArchivedChatsControl } from '@/components/chat/ArchivedChatsControl';
import { SaveLayoutDefaultControl } from '@/components/panels/SaveLayoutDefaultControl';
import { ActivityCardToggle } from '@/components/activity/ActivityCardControl';
import { shouldReserveSidebarTrafficLightRegion } from '../sidebar-layout';
import { appAdvisorTitlebarCornerWidthCss } from '@/components/app-advisor/AppAdvisorTitlebarCorner';
import { localPlatform } from '@/lib/local-platform';
import { useActiveCustomBot } from '@/components/bots/useBotWorkspace';
import { DesktopBotModeControl } from '@/components/bots/DesktopBotModeControl';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import { useOrchestratorName } from '@canopy/ui-app/orchestrator/OrchestratorName';

export interface AppAdvisorTopBarProps {
  /** Whether the App Advisor nav is collapsed (zero-width). */
  navCollapsed: boolean;
}

export const AppAdvisorTopBar = memo(function AppAdvisorTopBar({
  navCollapsed,
}: AppAdvisorTopBarProps): JSX.Element | null {
  const workspaceId = useStandaloneChatStore((s) => s.activeChatProjectId);
  const activeWorkEntryId = useStandaloneChatStore((s) => s.activeWorkEntryId);
  // A custom Bot's own glyph and name replace the Orchestrator's (BOTS-09).
  const customBot = useActiveCustomBot();
  const orchestratorName = useOrchestratorName();

  // The workspace surface only mounts this bar once an entry is active;
  // this is a defensive guard for the transition frames around switches.
  if (activeWorkEntryId === null) {
    return null;
  }

  const platform: NodeJS.Platform = localPlatform();
  const cornerWidth = navCollapsed
    ? appAdvisorTitlebarCornerWidthCss(
        shouldReserveSidebarTrafficLightRegion(platform),
      )
    : 0;

  return (
    <OrchestratorTopBar
      presentation="window"
      testIdPrefix="app-advisor"
      cornerWidth={cornerWidth}
      {...(customBot === null
        ? {}
        : {
            identity: {
              name: customBot.name,
              glyph: <BotGlyph value={customBot.glyph} size="xs" />,
            },
          })}
      titleAccessory={
        <DesktopBotModeControl
          botId={customBot?.botId ?? APP_ADVISOR_BOT_ID}
          botName={customBot?.name ?? orchestratorName}
        />
      }
      actions={
        <>
          <ArchivedChatsControl
            scope={{ projectId: workspaceId, worktreeId: activeWorkEntryId }}
          />
          <OpenDropdown
            projectId={workspaceId}
            worktreeId={activeWorkEntryId}
          />
          <ActivityCardToggle
            projectId={workspaceId}
            worktreeId={activeWorkEntryId}
          />
          <SaveLayoutDefaultControl
            projectId={workspaceId}
            worktreeId={activeWorkEntryId}
          />
        </>
      }
    />
  );
});
