import {
  worktreeSavedReferencesOfRow,
  worktreeStorageKeyOfRow,
  type WorktreeKeyRow,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import type { OperationRecord } from '@canopy/protocol/canopy-core';
import { getErrorCode } from './error-properties';
import { getHookQueue } from './hook-initiated-work';
import { logMainProcessWarn } from './main-process-logging';
import { readWorkspaceWorktreesDetailed } from './workspace-persistence';

export function isRecoveryUnavailable(error: unknown): error is Error {
  return (
    error instanceof Error && error.name === 'OperationRecoveryUnavailableError'
  );
}

export async function retryQueuedRead<T>(
  signal: AbortSignal,
  attempt: (stop: AbortSignal) => Promise<T | null>,
  onRetry?: () => void,
): Promise<T> {
  const shutdown = getHookQueue().recoverySignal;
  const stop = shutdown ? AbortSignal.any([signal, shutdown]) : signal;
  for (let delay = 1_000; ; delay = Math.min(delay * 2, 60_000)) {
    stop.throwIfAborted();
    const result = await attempt(stop);
    stop.throwIfAborted();
    if (result !== null) return result;
    onRetry?.();
    const wait = AbortSignal.any([stop, AbortSignal.timeout(delay)]);
    if (!wait.aborted)
      await new Promise<void>((resolve) => {
        wait.addEventListener('abort', () => resolve(), { once: true });
      });
  }
}

async function untilAborted<T>(
  signal: AbortSignal,
  read: Promise<T>,
): Promise<T | null> {
  let stop = (): void => {};
  const stopped = new Promise<null>((resolve) => {
    stop = (): void => resolve(null);
  });
  signal.addEventListener('abort', stop, { once: true });
  try {
    return await Promise.race([read, stopped]);
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

export async function readWorktreesAuthoritatively(
  workspaceId: string,
  signal: AbortSignal,
): Promise<readonly WorktreeKeyRow[]> {
  return retryQueuedRead(signal, async (stop) => {
    const read = await untilAborted(
      stop,
      readWorkspaceWorktreesDetailed(workspaceId).catch(() => null),
    );
    return read && (read.authority === 'ok' || read.authority === 'absent')
      ? read.worktrees
      : null;
  });
}

export async function savedWorktreeMatches(
  operation: OperationRecord,
  saved: { projectId: string; worktreeId: string },
  signal: AbortSignal,
): Promise<boolean> {
  const { workspaceId, worktreeId } = operation.scope;
  if (!workspaceId || !worktreeId || workspaceId !== saved.projectId)
    return false;
  if (worktreeId === saved.worktreeId) return true;
  const rows = await readWorktreesAuthoritatively(workspaceId, signal);
  const row =
    rows.find((candidate) => candidate.uuid === worktreeId) ??
    rows.find((candidate) => worktreeStorageKeyOfRow(candidate) === worktreeId);
  return !!row && worktreeSavedReferencesOfRow(row).includes(saved.worktreeId);
}

export async function saveQueuedStop(
  signal: AbortSignal,
  operationId: string,
  queueId: string,
  message: string,
): Promise<void> {
  await retryQueuedRead(signal, async () => {
    try {
      await getHookQueue().finishFailed(
        operationId,
        queueId,
        'core.initiatedWork.hookQueue.startFailed',
        message,
      );
      return true;
    } catch (error) {
      const code = getErrorCode(error);
      logMainProcessWarn(
        '[hook-queue] Could not save why queued hook work ended. Trying again.',
        {
          operationId,
          error: error instanceof Error ? error.name : 'unknown',
          ...(code !== undefined && { code }),
        },
      );
      return null;
    }
  });
}
