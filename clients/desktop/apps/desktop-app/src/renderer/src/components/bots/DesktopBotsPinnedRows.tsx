import type { JSX } from 'react';
import { BotsPinnedRows } from '@canopy/ui-app/bots';
import { useDesktopBotsSidebarContext } from './desktopBotsSidebarContext';

/**
 * The Bots pinned to one project, under its header (BOTS-08). Renders
 * nothing outside the sidebar, while the Bots section is hidden, or when no
 * Bot is pinned to the project.
 */
export function DesktopBotsPinnedRows({
  projectId,
  touch,
}: {
  readonly projectId: string;
  readonly touch?: boolean;
}): JSX.Element | null {
  const bots = useDesktopBotsSidebarContext();
  if (bots === null || !bots.visible) return null;
  return (
    <BotsPinnedRows
      snapshot={bots.snapshot}
      projectId={projectId}
      selectedBotId={
        bots.selectedPinnedProjectId === null ||
        bots.selectedPinnedProjectId === projectId
          ? bots.selectedBotId
          : null
      }
      onOpenBot={bots.onOpenBot}
      onOpenBotSettings={bots.onOpenBotSettings}
      statusFor={bots.statusFor}
      actions={bots.actions}
      touch={touch}
    />
  );
}
