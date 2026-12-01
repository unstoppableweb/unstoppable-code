import {
  CORE_CONTRACT_VIOLATION,
  CoreApiError,
  getCoreFacade,
} from '@/lib/agentic-core/core-facade';
import { loggerFor } from '@/lib/logger';
import { CloudWorktreeError } from './cloud-worktree-errors';

const log = loggerFor('cloud-worktree-sandbox-state');

/**
 * The worktree's current sandbox as Core reports it, read without waking it:
 * `lost` for Core's sticky loss (DELETED, FAILED with
 * `SANDBOX_RECOVERY_NEEDED`, or a confirmed 404), else whether it is awake. A
 * read that fails is neither "asleep" nor "lost": answering the sleeping
 * contract would offer a wake for a sandbox whose state is unknown. Core's
 * own error is rethrown (a timeout, rate limit or 5xx keeps its retryable
 * status), and a transport failure becomes a retryable 503.
 *
 * The answer can go stale before the session attaches: a sandbox that falls
 * asleep between this read and the replacement session's start is woken by
 * that attach. The window is inherent (Core has no conditional attach) and
 * accepted.
 */
export async function readWorktreeSandbox(
  accountId: string,
  sandboxId: string,
): Promise<'lost' | 'awake' | 'not-awake'> {
  try {
    const detail = await getCoreFacade().getSandbox(accountId, sandboxId);
    if (
      detail.status === 'DELETED' ||
      (detail.status === 'FAILED' &&
        detail.errorCode === 'SANDBOX_RECOVERY_NEEDED')
    ) {
      return 'lost';
    }
    return detail.status === 'READY' ? 'awake' : 'not-awake';
  } catch (error) {
    if (
      error instanceof CoreApiError &&
      error.status === 404 &&
      error.code !== CORE_CONTRACT_VIOLATION
    ) {
      return 'lost';
    }
    log.warn('worktree sandbox state unreadable before a chat continuation', {
      sandboxId,
      error: error instanceof Error ? error.message : String(error),
    });
    if (error instanceof CoreApiError) throw error;
    throw new CoreApiError(
      503,
      "Couldn't check the worktree sandbox. Try again.",
      'SANDBOX_STATE_UNAVAILABLE',
    );
  }
}

/** Checks Core's sticky loss before a worktree attach or paid wake. */
export async function assertWorktreeSandboxWakeable(
  accountId: string,
  sandboxId: string,
): Promise<void> {
  if ((await readWorktreeSandbox(accountId, sandboxId)) === 'lost') {
    throw new CloudWorktreeError('cloud-worktree-recovery-needed', {
      details: { reason: 'sandbox-lost' },
    });
  }
}
