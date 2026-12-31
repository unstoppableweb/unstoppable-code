import {
  TRY_AGAIN_LABEL,
  TRYING_AGAIN_LABEL,
} from '@canopy/ui-shared/components';
import { failureDetails } from '@/stores/actionFailureStore';
import type { ToastMeta } from '@/stores/toastStore';

export function sidebarFailureMeta({
  title,
  caught,
  retry,
  projectId,
  worktreeId,
}: {
  readonly title: string;
  readonly caught?: unknown;
  readonly retry?: () => void | Promise<unknown>;
  readonly projectId?: string;
  readonly worktreeId?: string;
}): ToastMeta {
  const { details } = failureDetails(caught);
  return {
    title,
    ...(caught === undefined ? {} : { caught }),
    ...(details === undefined ? {} : { copyDetails: details }),
    ...(projectId === undefined ? {} : { projectId }),
    ...(worktreeId === undefined ? {} : { worktreeId }),
    ...(retry === undefined
      ? {}
      : {
          action: {
            label: TRY_AGAIN_LABEL,
            busyLabel: TRYING_AGAIN_LABEL,
            onClick: async (): Promise<void> => {
              await retry();
            },
          },
        }),
    forceInApp: true,
    suppressOsNotification: true,
    blockMessageFromReplay: true,
  };
}

export function pinFailureCopy(
  noun: 'project' | 'task' | 'worktree',
  pinned: boolean,
  name: string | undefined,
): { readonly title: string; readonly message: string } {
  const subject = name?.trim() ? `“${name.trim()}”` : `the ${noun}`;
  return {
    title: `Couldn't ${pinned ? 'pin' : 'unpin'} the ${noun}`,
    message: `Your change to ${subject} wasn't saved.`,
  };
}

export const GROUP_CHANGE_FAILURE_TITLE = "Couldn't change the group";
export const GROUP_CHANGE_FAILURE_MESSAGE = "Your change wasn't saved.";
