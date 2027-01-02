import type { AppAdvisorWatcherSummary } from '@canopy/desktop-shared/types';
import { isSavedReferenceOfWorktreeRow } from '@canopy/desktop-shared/lib/worktree-saved-references';
import { botChatDestination } from '@/components/automations/resolveAutomationRunDestination';
import { useChatStore } from '@/stores/chatStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { isAppAdvisorDestination } from './watcherDisplay';

export type JumpToWatcherSubscriberResult =
  | { ok: true }
  | { ok: false; error: string };

export function jumpToWatcherSubscriberChat(
  watcher: AppAdvisorWatcherSummary,
): JumpToWatcherSubscriberResult {
  const destination = watcher.destination;
  if (isAppAdvisorDestination(destination)) {
    const { botId } = botChatDestination(
      destination.projectId,
      destination.chatId,
    );
    void window.api.appAdvisor.openWindow({
      focus: true,
      focusComposer: true,
      ...(botId === undefined ? {} : { botId }),
      chatId: destination.chatId,
    });
    return { ok: true };
  }

  const project = useProjectsStore
    .getState()
    .projects.find((item) => item.id === destination.projectId);
  const worktree =
    project && project.type !== 'cowork'
      ? project.worktrees.find((row) =>
          isSavedReferenceOfWorktreeRow(row, destination.worktreeId),
        )
      : undefined;
  if (!worktree) {
    return {
      ok: false,
      error: 'Destination worktree is no longer available.',
    };
  }

  useNavigationStore.getState().navigate('main');
  useChatStore.getState().selectWorktree(destination.projectId, worktree.uuid);
  useChatStore.getState().switchTab(destination.chatId, {
    projectId: destination.projectId,
    worktreeId: worktree.uuid,
  });
  return { ok: true };
}
