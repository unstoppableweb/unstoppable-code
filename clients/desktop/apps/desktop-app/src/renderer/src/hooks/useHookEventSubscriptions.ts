import { useEffect } from 'react';
import { useHooksStore } from '@/stores/hooksStore';
import { useGitHubStore } from '@/stores/githubStore';
import { addFailureToast, type ToastMeta } from '@/stores/toastStore';
import { buildHookCompletionToast } from '@/lib/hook-completion-toast';
import { worktreeToastOrigin } from '@/lib/toastWorktreeNavigation';
import { ownWorkToastError } from '@canopy/ui-shared/lib';
import { readHookChatStartNotice } from '@canopy/desktop-shared/lib/hook-chat-start-notice';
import { useProjectsStore } from '@/stores/projectsStore';
import type {
  HookCompleteEvent,
  HookOutputEvent,
  HookSkippedPausedEvent,
  HookStartedEvent,
} from '@canopy/desktop-shared/types';

export function useHookEventSubscriptions(): void {
  const appendOutput = useHooksStore((state) => state.appendOutput);
  const startRunFromEvent = useHooksStore((state) => state.startRunFromEvent);

  useEffect(() => {
    const unsubscribe = window.api.onHookStarted((event: HookStartedEvent) => {
      startRunFromEvent(event);
    });
    return unsubscribe;
  }, [startRunFromEvent]);

  useEffect(() => {
    const unsubscribe = window.api.onHookOutput((event: HookOutputEvent) => {
      appendOutput(event);
    });
    return unsubscribe;
  }, [appendOutput]);

  useEffect(() => {
    const unsubscribe = window.api.onHookComplete(
      (event: HookCompleteEvent) => {
        if (readHookChatStartNotice(event) === undefined)
          useHooksStore.getState().completeRunFromEvent(event);
        const toast = buildHookCompletionToast(event);
        if (!toast) {
          return;
        }

        const wk = `${event.projectId}/${event.worktreeId}`;
        const isTearingDown = useProjectsStore
          .getState()
          .tearingDownWorktrees.has(wk);
        if (isTearingDown) {
          return;
        }

        const project = useProjectsStore
          .getState()
          .projects.find((entry) => entry.id === event.projectId);
        const meta: ToastMeta = {
          category: 'Hook',
          workspaceName: project?.name,
          projectId: event.projectId,
          worktreeId: event.worktreeId,
        };
        if (toast.type === 'error') {
          addFailureToast({
            message: toast.message,
            error: ownWorkToastError(toast.message),
            origin: worktreeToastOrigin(event.projectId, event.worktreeId),
            meta: {
              ...meta,
              notificationScope: {
                projectId: event.projectId,
                worktreeId: event.worktreeId,
                eventClass: 'failure',
              },
            },
          });
          return;
        }
        useGitHubStore
          .getState()
          .addToast(toast.message, 'warning', undefined, {
            ...meta,
            notificationScope: {
              projectId: event.projectId,
              worktreeId: event.worktreeId,
              eventClass: 'routine',
            },
          });
      },
    );
    return unsubscribe;
  }, []);

  useEffect(() => {
    const unsubscribe = window.api.onHookSkippedPaused(
      (event: HookSkippedPausedEvent) => {
        const wk = `${event.projectId}/${event.worktreeId}`;
        const isTearingDown = useProjectsStore
          .getState()
          .tearingDownWorktrees.has(wk);
        if (isTearingDown) {
          return;
        }

        const project = useProjectsStore
          .getState()
          .projects.find((entry) => entry.id === event.projectId);
        useGitHubStore
          .getState()
          .addToast(
            `${event.hook.label} is paused — did not execute`,
            'info',
            undefined,
            {
              category: 'Hook',
              workspaceName: project?.name,
              projectId: event.projectId,
              worktreeId: event.worktreeId,
              notificationScope: {
                projectId: event.projectId,
                worktreeId: event.worktreeId,
                eventClass: 'routine',
              },
            },
          );
      },
    );
    return unsubscribe;
  }, []);
}
