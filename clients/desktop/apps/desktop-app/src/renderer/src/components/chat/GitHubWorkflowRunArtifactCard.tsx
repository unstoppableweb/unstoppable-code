import { memo, useEffect, useMemo, type JSX } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type {
  AppAdvisorWatcherSummary,
  GitHubWorkflowRunArtifactReceiptV1,
} from '@canopy/desktop-shared/types';
import { GitHubWorkflowRunActivityRow } from '@canopy/ui-app';
import { useAppAdvisorWatchersStore } from '@/stores/appAdvisorWatchersStore';
import { useChatStore } from '@/stores/chatStore';
import { chatFailurePlace, failureDetails } from '@/stores/actionFailureStore';
import { WatcherManagementButton } from '@/components/watchers/WatcherManagementButton';
import { refreshGitHubWorkflowRunReceipt } from './agent-artifact-projection';
import {
  openAgentArtifactNavigation,
  raiseCardFailure,
} from './agent-artifact-navigation';

interface GitHubWorkflowRunArtifactCardProps {
  receipt: GitHubWorkflowRunArtifactReceiptV1;
  chatTarget?: { projectId: string; worktreeId: string; chatId: string };
  ownerUserMessageId?: string;
}

function watchesRun(
  watcher: AppAdvisorWatcherSummary,
  receipt: GitHubWorkflowRunArtifactReceiptV1,
): boolean {
  return (
    watcher.trigger === 'github_workflow_runs_changed' &&
    watcher.githubProgress?.runs.some(
      (run) =>
        run.repository === receipt.repository && run.runId === receipt.runId,
    ) === true
  );
}

export const GitHubWorkflowRunArtifactCard = memo(
  function GitHubWorkflowRunArtifactCard({
    receipt,
    chatTarget,
    ownerUserMessageId,
  }: GitHubWorkflowRunArtifactCardProps): JSX.Element {
    const { watchers, completedWatchers } = useAppAdvisorWatchersStore(
      useShallow((state) => ({
        watchers: state.watchers,
        completedWatchers: state.completedWatchers,
      })),
    );
    const live = useMemo(
      () =>
        refreshGitHubWorkflowRunReceipt(receipt, [
          ...watchers,
          ...(completedWatchers ?? []),
        ]),
      [completedWatchers, receipt, watchers],
    );

    useEffect(() => {
      if (live === receipt || !chatTarget || !ownerUserMessageId) return;
      useChatStore
        .getState()
        .recordAgentArtifactCarry(chatTarget, ownerUserMessageId, [live]);
    }, [chatTarget, live, ownerUserMessageId, receipt]);

    const matchingWatchers = useMemo(
      () =>
        watchers.filter(
          (watcher) =>
            watcher.id === live.watcherId ||
            (chatTarget !== undefined &&
              watcher.destination.projectId === chatTarget.projectId &&
              watcher.destination.worktreeId === chatTarget.worktreeId &&
              watcher.destination.chatId === chatTarget.chatId &&
              watchesRun(watcher, live)),
        ),
      [chatTarget, live, watchers],
    );

    const origin = chatTarget && chatFailurePlace(chatTarget);
    const openExternal = async (url: string): Promise<void> => {
      await window.api.browser.openLink({ url }).catch((error: unknown) =>
        raiseCardFailure(origin, {
          source: 'chat-github-job-open',
          message: "Couldn't open GitHub.",
          ...failureDetails(error),
          retry: () => openExternal(url),
        }),
      );
    };

    return (
      <GitHubWorkflowRunActivityRow
        run={live}
        onOpen={(): void =>
          void openAgentArtifactNavigation(live.navigationTarget, origin)
        }
        onJobClick={(job): void => void openExternal(job.htmlUrl)}
        renderWatcherButton={(): JSX.Element | null =>
          matchingWatchers.length > 0 ? (
            <WatcherManagementButton
              watchers={matchingWatchers}
              modalTitle="GitHub workflow watchers"
              modalEmptyMessage="No active watchers for this workflow run."
              ariaLabel="Manage GitHub workflow watchers"
              dataTestId={`github-workflow-run-watchers-${live.runId}`}
            />
          ) : null
        }
      />
    );
  },
);
