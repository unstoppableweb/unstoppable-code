import type { JSX } from 'react';
import { BotCreatorMarkSlot, useLiveCreatorBot } from '@canopy/ui-app/bots';
import { useDesktopBotsSidebarContext } from './desktopBotsSidebarContext';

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

export function useDesktopBotCreatorMarkShown(
  botId: string | undefined,
): boolean {
  const bots = useDesktopBotsSidebarContext();
  const live = useLiveCreatorBot(bots === null ? undefined : botId);
  return bots !== null && live !== null;
}
