export const WORKTREE_STATES_PAGE_STORAGE_KEY = 'canopy.dev.worktreeStatesPage';

export function isWorktreeStatesPageEnabled(): boolean {
  if (__CANOPY_E2E__) return true;
  if (window.devInfo?.isDev !== true) return false;
  try {
    return (
      window.localStorage.getItem(WORKTREE_STATES_PAGE_STORAGE_KEY) === '1'
    );
  } catch {
    return false;
  }
}
