/**
 * A repository worktree with no chat (REG-3022, D2) has nothing to address:
 * its sandbox is reached through a chat's routes and credentials.
 */
export const CHATLESS_WORKTREE_MESSAGE = 'Start a chat in this worktree first.';

export class CloudFileRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
    readonly details?: unknown,
    message = `cloud file request failed with ${status}`,
  ) {
    super(message);
    this.name = 'CloudFileRequestError';
  }
}

export function chatlessSandboxError(): CloudFileRequestError {
  return new CloudFileRequestError(
    409,
    'SANDBOX_NOT_READY',
    { wakeAllowed: false },
    CHATLESS_WORKTREE_MESSAGE,
  );
}
