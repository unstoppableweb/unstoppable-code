/**
 * The shell refuses a second create while one is already running, so that one
 * gesture cannot mint two worktrees. That refusal is an INTERNAL concurrency
 * outcome, not something the person who pressed send did wrong — the create
 * they are waiting on is running normally and owns the result.
 *
 * It needs its own type because the New Task composer decides what to render
 * from the rejection it gets back, and a bare `Error` there is indistinguishable
 * from a real failure. Presented as one, it reads as a dead end mid-wait: the
 * surface says "Starting your chat", then flips to red, then lands on the chat
 * anyway a few seconds later.
 *
 * The window used to be narrow enough to be rare. A create now waits out a
 * workspace sandbox bind (`WORKSPACE_PROVISIONING_ATTEMPTS`, up to ~18s), so it
 * holds the guard for long enough that any second dispatch in that window hits
 * it reliably.
 */
export class WorktreeCreateAlreadyInFlightError extends Error {
  constructor() {
    super('A worktree is already being created.');
    this.name = 'WorktreeCreateAlreadyInFlightError';
  }
}

export function isWorktreeCreateAlreadyInFlight(error: unknown): boolean {
  return error instanceof WorktreeCreateAlreadyInFlightError;
}

/** What the shell's notice says while an accepted create is reconciled. */
export const WORKTREE_CREATE_PENDING_MESSAGE =
  'Task creation is still pending. This page will keep checking for the created task.';

/** The shell owns the pending notice while it reconciles the accepted create. */
export class WorktreeCreatePendingError extends Error {
  constructor() {
    super(WORKTREE_CREATE_PENDING_MESSAGE);
    this.name = 'WorktreeCreatePendingError';
  }
}

export function isWorktreeCreatePending(error: unknown): boolean {
  return error instanceof WorktreeCreatePendingError;
}
