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
    // A pull request without a link has nothing to open (CAN-7778).
    if (!repo.status || repo.status.prUrl === '') {
      continue;
    }
    options.push({
      repoId: repo.repoId,
      repoName: repo.repoName,
      prNumber: repo.status.prNumber,
      prUrl: repo.status.prUrl,
      prTitle: repo.status.title,
      prState: repo.status.state,
      ...(isPairedComputerId(projectId)
        ? { pairedKey: `${projectId}/${worktreeId}` }
        : {}),
    });
  }
  return options;
}

export function openCurrentWorktreePr(): OpenCurrentPrResult {
  // The task shown, on this computer or another (CAN-7778): only its pull
  // request status is read, and a paired task's links were validated when
  // they arrived, so no id reaches this computer's handlers.
  const selection = activeChatSelection(useChatStore.getState());
  if (!selection || isCoworkChatTarget(selection.projectId)) {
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
  if (isPairedComputerId(selection.projectId))
    closeWhenTaskLeaves(selection.projectId, selection.worktreeId);
  return { kind: 'picker', options };
}

/**
 * Closes a picker of another computer's pull requests once its task isn't
 * the one shown: another task, or the paired view closing while this
 * window checks the account, which drops no store (CAN-9196).
 */
function closeWhenTaskLeaves(projectId: string, worktreeId: string): void {
  const stop = (): void => {
    stopChat();
    stopNavigation();
  };
  const stopChat = useChatStore.subscribe((state) => {
    const shown = activeChatSelection(state);
    if (shown?.projectId === projectId && shown.worktreeId === worktreeId)
      return;
    stop();
    useNavigationStore.getState().closePrPicker();
  });
  const stopNavigation = useNavigationStore.subscribe((state) => {
    if (!state.prPickerOpen) stop();
  });
}
