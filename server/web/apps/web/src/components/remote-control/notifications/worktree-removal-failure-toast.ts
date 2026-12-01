import {
  ownWorkToastError,
  unclassifiedToastError,
} from '@canopy/ui-shared/lib';
import type { RemoteControlWorktreeArchiveFailure } from '@/lib/remote-control/worktree-archive-refusals';
import { captureWebAppError } from '@/lib/web-app-error';
import type { ToastInput } from './toast-store';

/**
 * A background worktree removal that failed, linking to the worktree. A refusal
 * is about the worktree, so it is neither recorded nor reportable. A failed
 * command may be a defect until CAN-5118 tells external failures apart, and is
 * recorded here, once.
 */
export function worktreeRemovalFailureToast(
  {
    message,
    source,
    workspaceLocalId,
    worktreeLocalId,
  }: RemoteControlWorktreeArchiveFailure,
  /** Returns `false` when the worktree is gone, which keeps the toast up. */
  openWorktree: (workspaceLocalId: string, worktreeLocalId: string) => boolean,
): ToastInput {
  const origin = {
    label: 'Open worktree',
    open: (): boolean => openWorktree(workspaceLocalId, worktreeLocalId),
  };
  if (source === 'refusal') {
    return {
      type: 'error',
      message,
      failure: { error: ownWorkToastError(message), origin },
    };
  }
  const { appError, telemetry } = captureWebAppError(
    unclassifiedToastError(),
    'toast',
  );
  return {
    type: 'error',
    message,
    failure: {
      error: appError ?? unclassifiedToastError(),
      origin,
      ...(telemetry === null ? {} : { telemetry }),
    },
  };
}
