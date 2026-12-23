import { access } from 'node:fs/promises';
import { installDetectedPlansPathResolver } from '@canopy/core-runtime/node/plans';
import { worktreeStorageKey } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { clearDetectedPlansOnDaemon } from './daemon-plan-detected-write-route';
import { isMissingFileError } from './fs-utils';
import { logMainProcessWarn } from './main-process-logging';
import { resolveDetectedPlansFilePath } from './resolve-worktree';

/*
 * Electron main's detected plans: the display read only. The daemon is the
 * file's only writer, its entries (CAN-9910) and a deleted worktree's clear
 * (CAN-4494) alike.
 */

export { readDetectedPlans } from '@canopy/core-runtime/node/plans';

installDetectedPlansPathResolver(resolveDetectedPlansFilePath);

/**
 * Whether a clear the daemon didn't take may succeed later: nothing was sent
 * or its outcome is unknown (`unavailable`), the daemon admitted no
 * dataCleanup hold for it (the fence's refusals carry no code), or its call
 * ended first. A damaged file, a storage key another worktree owns, or any
 * other refusal would be refused again, so it is never queued.
 */
function retryableClear(error: CanopyOperationError): boolean {
  const { kind, code } = error.payload;
  return (
    kind === 'unavailable' ||
    kind === 'deadline_exceeded' ||
    kind === 'cancelled' ||
    (kind === 'failed_precondition' && code === undefined)
  );
}

/**
 * The clear's refusal once its retry couldn't be queued either: the route's
 * copy promises automatic removal, which only a queued entry delivers.
 */
function unscheduledClear(error: CanopyOperationError): CanopyOperationError {
  const outcome =
    error.payload.retry.kind === 'same_idempotency_key'
      ? "Couldn't confirm these detected plans were removed"
      : "Couldn't remove these detected plans";
  return new CanopyOperationError(
    {
      ...error.payload,
      message: `${outcome}, and couldn't schedule their removal for later.`,
    },
    error,
  );
}

/**
 * Clears the worktree's detected-plans file on the daemon, named by its
 * storage key (the one captured from its row, when the caller runs under
 * captured keys). A worktree with no file has nothing to clear, so the
 * daemon isn't asked. A clear the daemon can't take now is queued for the
 * next owner lease's sweep and rejects with the daemon's error, or, when it
 * can't be queued, with one that promises no retry; main never removes the
 * file itself.
 */
export async function deleteDetectedPlansForWorktree(
  projectId: string,
  worktreeId: string,
): Promise<void> {
  const filePath = resolveDetectedPlansFilePath(projectId, worktreeId);
  try {
    await access(filePath);
  } catch (error) {
    if (isMissingFileError(error)) return;
  }
  try {
    await clearDetectedPlansOnDaemon({
      scope: { projectId, worktreeId },
      storageKey: worktreeStorageKey(projectId, worktreeId),
    });
  } catch (error) {
    if (!(error instanceof CanopyOperationError) || !retryableClear(error))
      throw error;
    try {
      // Loaded on use: the queue's sweep loads this module. The sweep reads an
      // empty worktree list as unproven, so a code workspace's last worktree
      // stays queued until another is listed (D3-7 retires the queue).
      const { queueWorktreeDataPurge } =
        await import('./worktree-data-purge-queue');
      await queueWorktreeDataPurge({ projectId, worktreeId });
    } catch (queueError) {
      logMainProcessWarn(
        'Failed to queue the removal of deleted worktree data.',
        {
          error:
            queueError instanceof Error
              ? queueError.message
              : String(queueError),
        },
      );
      throw unscheduledClear(error);
    }
    throw error;
  }
}
