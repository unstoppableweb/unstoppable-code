import type { JSX } from 'react';
import { BotCreatorMarkSlot } from '@canopy/ui-app/bots';
import { useDesktopBotsSidebarContext } from './desktopBotsSidebarContext';

/**
 * The creator mark on a sidebar task row a Bot created (BOTS-21). Opens the
 * Bot the way its sidebar row does. Renders nothing outside the sidebar,
 * while Bots is off, or for a Bot the registry cannot name.
 */
export function DesktopBotCreatorMark({
  botId,
  projectId,
  taskId,
  testIdSuffix,
}: {
  readonly botId: string;
  readonly projectId: string;
  readonly taskId: string;
  readonly testIdSuffix?: string;
}): JSX.Element | null {
  const bots = useDesktopBotsSidebarContext();
  if (bots === null) return null;
  return (
    <BotCreatorMarkSlot
      creatorBotId={botId}
      projectId={projectId}
      taskId={taskId}
      onOpenBot={bots.onOpenBot}
      {...(testIdSuffix === undefined ? {} : { testIdSuffix })}
    />
  );
}
