import type { BrowserWindow } from 'electron';
import { validateId } from '../lib/validation';
import { triggerManualRefresh } from '../lib/worktree-summary-scheduler';

export function refreshWorktreeSummary(
  projectId: string,
  worktreeId: string,
  getWindow: () => BrowserWindow | null,
  beforeAdmit?: () => void,
): Promise<void> {
  validateId(projectId, 'projectId');
  validateId(worktreeId, 'worktreeId');
  return triggerManualRefresh(projectId, worktreeId, getWindow, beforeAdmit);
}
