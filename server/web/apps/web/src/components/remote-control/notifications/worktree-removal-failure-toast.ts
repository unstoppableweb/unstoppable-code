import {
  ownWorkToastError,
  unclassifiedToastError,
} from '@canopy/ui-shared/lib';
import type { RemoteControlWorktreeArchiveFailure } from '@/lib/remote-control/worktree-archive-refusals';
import { captureWebAppError } from '@/lib/web-app-error';
import type { ToastInput } from './toast-store';

export function worktreeRemovalFailureToast(
  {
    message,
    source,
    workspaceLocalId,
    worktreeLocalId,
  }: RemoteControlWorktreeArchiveFailure,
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
