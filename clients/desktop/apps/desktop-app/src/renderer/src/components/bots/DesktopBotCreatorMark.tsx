import type { JSX } from 'react';
import { BotCreatorMarkSlot, useLiveCreatorBot } from '@canopy/ui-app/bots';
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

/**
 * Whether {@link DesktopBotCreatorMark} renders for `botId`: Bots is on and
 * the directory names a live Bot. A worktree row reserves room for the mark
 * (CAN-10133), so it passes the slot only when this holds.
 */
export function useDesktopBotCreatorMarkShown(
  botId: string | undefined,
): boolean {
  const bots = useDesktopBotsSidebarContext();
  const live = useLiveCreatorBot(bots === null ? undefined : botId);
  return bots !== null && live !== null;
}
