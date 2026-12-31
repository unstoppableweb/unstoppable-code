import { toAppError } from '@canopy/protocol/app-errors';
import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import { chatStoreApi } from './store-ref';
import { chatScopeKey } from './revisioned-sync';
import { CHAT_STATE_UNCONFIRMED_NOTICE } from './revisioned-copy';
import { worktreeKey } from './utils';
import {
  isPairedSessionOver,
  pairedComputerConnectionForProject,
  usePairedComputerConnectionStore,
} from './paired-computer/connection-store';
import {
  isPairedAccountUnconfirmed,
  type PairedFenceToken,
} from './paired-computer/account-generation';
import {
  recoverPairedChatScope,
  waitForPairedAccountConfirmation,
} from './paired-computer';

export function isPairedCallTimeout(error: unknown): boolean {
  return (
    toAppError(resolveClientAppError(error))?.code ===
    'external.remote_request_timed_out'
  );
}

export async function pairedNoticeFenceHolds(
  fence: PairedFenceToken,
): Promise<boolean> {
  if (
    isPairedAccountUnconfirmed() &&
    !(await waitForPairedAccountConfirmation())
  )
    return false;
  return fence.isCurrent();
}

type PairedChangeTarget = {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId?: string;
};

export type PairedReread = 'reading' | 'unconfirmed' | 'gone';

export async function rereadPairedChat(
  fence: PairedFenceToken,
  target: PairedChangeTarget,
  beforeRead?: () => void,
): Promise<PairedReread> {
  if (!(await pairedNoticeFenceHolds(fence)) || !fence.isCurrent())
    return fence.isCurrent() ? 'unconfirmed' : 'gone';
  const connection = pairedComputerConnectionForProject(
    usePairedComputerConnectionStore.getState(),
    target.projectId,
  );
  if (connection === undefined || isPairedSessionOver(connection.state))
    return 'gone';
  const scope = chatStoreApi().getState().worktreeChats[worktreeKey(target)];
  if (
    scope === undefined ||
    (target.chatId !== undefined &&
      !scope.tabs.some((tab) => tab.id === target.chatId))
  )
    return 'gone';
  beforeRead?.();
  recoverPairedChatScope(target.projectId, target.worktreeId);
  return 'reading';
}

export function showUnconfirmedPairedChange(
  fence: PairedFenceToken,
  target: PairedChangeTarget,
): Promise<PairedReread> {
  return rereadPairedChat(fence, target, () => {
    chatStoreApi().setState((current) => ({
      chatStateNotices: {
        ...current.chatStateNotices,
        [chatScopeKey(target.projectId, target.worktreeId)]: {
          kind: 'unconfirmed',
          message: CHAT_STATE_UNCONFIRMED_NOTICE,
        },
      },
    }));
  });
}
