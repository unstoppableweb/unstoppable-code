import { useGitHubStore } from '@/stores/githubStore';
import { requestChangedFilesRefresh } from '@/stores/changedFilesRefreshRuntime';

export async function refreshWorktreeActivity(
  projectId: string,
  worktreeId: string,
): Promise<void> {
  try {
    await requestChangedFilesRefresh(projectId, worktreeId, {
      kind: 'mutation',
    });
  } catch {}

  await useGitHubStore.getState().requestFastRefresh(projectId, worktreeId);
}
