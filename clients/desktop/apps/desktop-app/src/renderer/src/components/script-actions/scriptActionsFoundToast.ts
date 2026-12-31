import type { ScriptActionsAddReceipt } from '@canopy/protocol/script-actions';
import {
  requestScriptActionsReview,
  scriptActionsFoundMessage,
  shouldNotifyScriptActionsReceipt,
} from '@canopy/ui-app/script-actions';
import { useChatStore } from '@/stores/chatStore';
import { useGitHubStore } from '@/stores/githubStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { revokeToastsByKey } from '@/stores/toastStore';
import {
  scriptActionsReceiptTargetName,
  scriptActionsReviewWorktreeId,
} from './desktopScriptActions';

export function showScriptActionsFoundToast(
  receipt: ScriptActionsAddReceipt,
  isFirstNotice: (operationId: string) => boolean,
): boolean {
  if (!shouldNotifyScriptActionsReceipt(receipt)) return false;
  if (!isFirstNotice(receipt.operationId)) return false;
  const projects = useProjectsStore.getState().projects;
  const project = projects.find((entry) => entry.id === receipt.projectId);
  const reviewWorktreeId = (): string | null =>
    scriptActionsReviewWorktreeId(
      useProjectsStore.getState().projects,
      useChatStore.getState().selectedWorktree,
      receipt,
    );
  const reviewable = reviewWorktreeId() !== null;
  const key = `script-actions-found:${receipt.operationId}`;
  useGitHubStore
    .getState()
    .addToast(
      scriptActionsFoundMessage(
        receipt.pendingCount,
        scriptActionsReceiptTargetName(projects, receipt),
        reviewable,
      ),
      'info',
      undefined,
      {
        key,
        category: 'Script',
        projectId: receipt.projectId,
        ...(project ? { workspaceName: project.name } : {}),
        suppressOsNotification: true,
        ...(reviewable
          ? {
              action: {
                label: 'Review',
                keepOpen: true,
                onClick: (): void => {
                  const worktreeId = reviewWorktreeId();
                  if (worktreeId === null) return;
                  const opened = requestScriptActionsReview({
                    projectId: receipt.projectId,
                    worktreeId,
                    source: 'toast',
                  });
                  if (opened) revokeToastsByKey(key);
                },
              },
            }
          : {}),
      },
    );
  return true;
}
