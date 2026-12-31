import { access } from 'node:fs/promises';
import { installDetectedPlansPathResolver } from '@canopy/core-runtime/node/plans';
import { worktreeStorageKey } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { clearDetectedPlansOnDaemon } from './daemon-plan-detected-write-route';
import { isMissingFileError } from './fs-utils';
import { logMainProcessWarn } from './main-process-logging';
import { resolveDetectedPlansFilePath } from './resolve-worktree';

export { readDetectedPlans } from '@canopy/core-runtime/node/plans';

installDetectedPlansPathResolver(resolveDetectedPlansFilePath);

function retryableClear(error: CanopyOperationError): boolean {
  const { kind, code } = error.payload;
  return (
    kind === 'unavailable' ||
    kind === 'deadline_exceeded' ||
    kind === 'cancelled' ||
    (kind === 'failed_precondition' && code === undefined)
  );
}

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
