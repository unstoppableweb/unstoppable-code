import { useEffect, type JSX } from 'react';
import {
  BotHeldTaskNotice,
  useBotHeldTask,
  useBotHeldTasksRefresh,
} from '@canopy/ui-app/bots';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import { useChatSidebarStore } from '@/stores/chatSidebarStore';

export function DesktopBotHeldTaskNotice({
  projectId,
  worktreeId,
}: {
  readonly projectId: string;
  readonly worktreeId: string;
}): JSX.Element | null {
  const held = useBotHeldTask({ projectId, taskId: worktreeId });
  const refresh = useBotHeldTasksRefresh();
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
