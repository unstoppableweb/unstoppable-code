import type { WorktreePrStatus } from '@canopy/desktop-shared/types/github';

export type WorktreePrStatusChangeListener = (event: {
  projectId: string;
  worktreeId: string;
  status: WorktreePrStatus | null;
}) => void;

const listeners = new Set<WorktreePrStatusChangeListener>();

export function addWorktreePrStatusChangeListener(
  fn: WorktreePrStatusChangeListener,
): void {
  listeners.add(fn);
}

export function removeWorktreePrStatusChangeListener(
  fn: WorktreePrStatusChangeListener,
): void {
  listeners.delete(fn);
}

export function emitWorktreePrStatusChange(
  projectId: string,
  worktreeId: string,
  status: WorktreePrStatus | null,
): void {
  listeners.forEach((listener) => {
    try {
      listener({ projectId, worktreeId, status });
    } catch {}
  });
}
