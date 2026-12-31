import type { JSX } from 'react';
import { BotsProjectUnpinMenuItems } from '@canopy/ui-app/bots';
import type { ActionMenuItem } from '@canopy/ui-shared/components';
import { useDesktopBotsSidebarContext } from './desktopBotsSidebarContext';

/**
 * The "Unpin <name> Bot" rows of a project's own menu (CAN-8938). Renders
 * nothing outside the sidebar, while the Bots section is hidden, or when no
 * Bot is pinned to the project.
 */
export function DesktopBotsProjectUnpinMenuItems({
  projectId,
  onSelect,
}: {
  readonly projectId: string;
  readonly onSelect: (item: ActionMenuItem<string>) => void;
}): JSX.Element | null {
  const bots = useDesktopBotsSidebarContext();
  if (bots === null || !bots.visible) return null;
  return (
    <BotsProjectUnpinMenuItems
      snapshot={bots.snapshot}
      projectId={projectId}
      actions={bots.actions}
      onSelect={onSelect}
    />
  );
}
