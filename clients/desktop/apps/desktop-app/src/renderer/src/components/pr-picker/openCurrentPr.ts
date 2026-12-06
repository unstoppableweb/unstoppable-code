import { useChatStore } from '@/stores/chatStore';
import { activeChatSelection } from '@/stores/chat/active-chat-selection';
import { useGitHubStore } from '@/stores/githubStore';
import {
  useNavigationStore,
  type PrPickerOption,
} from '@/stores/navigationStore';
import { isCoworkChatTarget } from '@/lib/cowork';
import { openUrlExternally } from './openUrlExternally';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';

export type OpenCurrentPrResult =
  | { kind: 'opened'; option: PrPickerOption }
  | { kind: 'picker'; options: PrPickerOption[] }
  | { kind: 'no-worktree' }
  | { kind: 'no-prs' };

function collectWorktreePrOptions(
  projectId: string,
  worktreeId: string,
): PrPickerOption[] {
  const status =
    useGitHubStore.getState().prStatuses[`${projectId}/${worktreeId}`];
  if (!status) {
    return [];
  }
  const options: PrPickerOption[] = [];
  for (const repo of status.repos) {
    if (!repo.status) {
      continue;
    }
    options.push({
      repoId: repo.repoId,
      repoName: repo.repoName,
      prNumber: repo.status.prNumber,
      prUrl: repo.status.prUrl,
      prTitle: repo.status.title,
      prState: repo.status.state,
    });
  }
  return options;
}

export function openCurrentWorktreePr(): OpenCurrentPrResult {
  // The task shown. The picker stays on this computer's tasks: a task on
  // another computer opens nothing here (CAN-7778).
  const selection = activeChatSelection(useChatStore.getState());
  if (
    !selection ||
    isCoworkChatTarget(selection.projectId) ||
    isPairedComputerId(selection.projectId)
  ) {
    return { kind: 'no-worktree' };
  }

  const options = collectWorktreePrOptions(
    selection.projectId,
    selection.worktreeId,
  );

  if (options.length === 0) {
    return { kind: 'no-prs' };
  }

  if (options.length === 1) {
    openUrlExternally(options[0].prUrl);
    return { kind: 'opened', option: options[0] };
  }

  useNavigationStore.getState().openPrPicker(options);
  return { kind: 'picker', options };
}
