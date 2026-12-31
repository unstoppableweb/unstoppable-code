import { useEffect, type JSX } from 'react';
import {
  BotHeldTaskNotice,
  useBotHeldTask,
  useBotHeldTasksRefresh,
} from '@canopy/ui-app/bots';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import { useChatSidebarStore } from '@/stores/chatSidebarStore';

/**
 * CAN-10290: the one quiet line at the top of a held Bot task's chat, while
 * main holds the task for a free slot. Renders nothing otherwise, including
 * while the held tasks can't be read. Change opens the Bot's settings at
 * Work at once, in the Bot page's current layout.
 */
export function DesktopBotHeldTaskNotice({
  projectId,
  worktreeId,
}: {
  readonly projectId: string;
  readonly worktreeId: string;
}): JSX.Element | null {
  const held = useBotHeldTask({ projectId, taskId: worktreeId });
  const refresh = useBotHeldTasksRefresh();
  // A chat of the held task started here (a person's message, or the held
  // send landing): main no longer lists it as waiting, but that changes no
  // held row, so ask once rather than wait for the next notice.
  const started = useChatSidebarStore(
    (state) =>
      held !== null &&
      (state.worktrees[`${projectId}/${worktreeId}`]?.tabs.some(
        (tab) => tab.status !== 'idle',
      ) ??
        false),
  );
  useEffect(() => {
    if (started) refresh?.();
  }, [started, refresh]);
  if (held === null) return null;
  const botId = held.botId;
  return (
    <div className="mx-auto w-full max-w-[var(--chat-reading-width)] chat-width-transition shrink-0 px-4 pt-3">
      <BotHeldTaskNotice
        workAtOnce={held.workAtOnce}
        onChange={(): void => {
          const store = useAppAdvisorStore.getState();
          store.openBot(botId, {
            docked: store.layout === 'docked',
            openSettings: true,
            settingsFocus: 'workAtOnce',
          });
        }}
      />
    </div>
  );
}
