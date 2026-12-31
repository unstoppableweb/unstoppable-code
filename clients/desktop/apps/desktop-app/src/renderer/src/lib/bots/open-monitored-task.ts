import type { BotMonitoredTask } from '@canopy/app-core';
import { isCoworkChatTarget } from '@/lib/cowork';
import { dismissPageLikeViewers } from '@/lib/dismissPageLikeViewers';
import { openCoworkWorkEntryOnClick } from '@/lib/openCoworkWorkEntryFromSidebar';
import { useChatStore } from '@/stores/chatStore';
import { useNavigationStore } from '@/stores/navigationStore';

/**
 * Opens a Bot-monitored task from a monitor listing (CAN-8332), as a click
 * on its sidebar row does: a Work Entry on the chat page, a worktree on the
 * main page. Main window only; the Bot window offers no Open.
 */
export function openMonitoredTask(task: BotMonitoredTask): void {
  if (isCoworkChatTarget(task.projectId)) {
    openCoworkWorkEntryOnClick(task.projectId, task.taskId);
    if (useNavigationStore.getState().activePage !== 'chat')
      useNavigationStore.getState().navigate('chat');
    return;
  }
  dismissPageLikeViewers();
  useChatStore.getState().selectWorktree(task.projectId, task.taskId);
  useNavigationStore.getState().navigate('main');
}
