import type { JSX, ReactNode } from 'react';
import {
  BotsProjectGlyph,
  BotsProjectUnpinMenuItems,
} from '@canopy/ui-app/bots';
import type { ActionMenuItem } from '@canopy/ui-shared/components';
import { useDesktopBotsSidebarContext } from './desktopBotsSidebarContext';

/**
 * A project's leading icon, replaced by the glyph of the first Bot pinned to
 * it (CAN-8938). Shows the project's own icon outside the sidebar, while the
 * Bots section is hidden, or when no Bot is pinned to the project.
 */
export function DesktopBotsProjectGlyph({
  projectId,
  fallback,
}: {
  readonly projectId: string;
  readonly fallback: ReactNode;
}): JSX.Element {
  const bots = useDesktopBotsSidebarContext();
  if (bots === null || !bots.visible) return <>{fallback}</>;
  return (
    <BotsProjectGlyph
      snapshot={bots.snapshot}
      projectId={projectId}
      fallback={fallback}
    />
  );
}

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
