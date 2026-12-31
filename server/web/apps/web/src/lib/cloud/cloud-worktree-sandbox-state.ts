import {
  CORE_CONTRACT_VIOLATION,
  CoreApiError,
  getCoreFacade,
} from '@/lib/agentic-core/core-facade';
import { loggerFor } from '@/lib/logger';
import { CloudWorktreeError } from './cloud-worktree-errors';

const log = loggerFor('cloud-worktree-sandbox-state');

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
