export class WorktreeCreateAlreadyInFlightError extends Error {
  constructor() {
    super('A worktree is already being created.');
    this.name = 'WorktreeCreateAlreadyInFlightError';
  }
}

export function isWorktreeCreateAlreadyInFlight(error: unknown): boolean {
  return error instanceof WorktreeCreateAlreadyInFlightError;
}

export const WORKTREE_CREATE_PENDING_MESSAGE =
  'Task creation is still pending. This page will keep checking for the created task.';

export class WorktreeCreatePendingError extends Error {
  constructor() {
    super(WORKTREE_CREATE_PENDING_MESSAGE);
    this.name = 'WorktreeCreatePendingError';
  }
}

export function isWorktreeCreatePending(error: unknown): boolean {
  return error instanceof WorktreeCreatePendingError;
}
