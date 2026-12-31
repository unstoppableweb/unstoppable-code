export type WorktreeUiStatus =
  | 'idle'
  | 'planning'
  | 'working'
  | 'unread'
  | 'done';

export interface WorktreeStatusInputs {
  isDone: boolean;
  hasUnread: boolean;
  isWorking: boolean;
  isPlanning: boolean;
}

export function computeWorktreeUiStatus(
  inputs: WorktreeStatusInputs,
): WorktreeUiStatus {
  if (inputs.isDone) return 'done';
  if (inputs.hasUnread) return 'unread';
  if (inputs.isWorking) return 'working';
  if (inputs.isPlanning) return 'planning';
  return 'idle';
}
