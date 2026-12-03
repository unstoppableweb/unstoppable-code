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

/** Whether a paired call failed because its computer didn't answer in time. */
export function isPairedCallTimeout(error: unknown): boolean {
  return (
    toAppError(resolveClientAppError(error))?.code ===
    'external.remote_request_timed_out'
  );
}

/**
 * Whether a paired notice for `fence` may still be written: it waits for an
 * account check under way, then holds only while the fence does (CAN-8368).
 */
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
  /** The chat changed; absent, a change to the task itself (CAN-8567). */
  readonly chatId?: string;
};

/**
 * How a paired re-read went: started, not started while the account is
 * still unconfirmed, or not started because the fence moved, the session
 * ended or the chat closed.
 */
export type PairedReread = 'reading' | 'unconfirmed' | 'gone';

/**
 * Reads a paired chat again after a change whose answer didn't settle it
 * (CAN-8698). As a paired refusal does, it waits for an account check under
 * way, then reads nothing if its fence moved or its chat closed (CAN-8368),
 * or if that computer ended the session. It supersedes any read already out,
 * which may predate the change, and marks the loaded chats stale, as a
 * reconnect does (`recoverPairedChatScope`).
 */
export async function rereadPairedChat(
  fence: PairedFenceToken,
  target: PairedChangeTarget,
  beforeRead?: () => void,
): Promise<PairedReread> {
  // Rechecked in the turn that reads: the account can change after the check.
  if (!(await pairedNoticeFenceHolds(fence)) || !fence.isCurrent())
    return fence.isCurrent() ? 'unconfirmed' : 'gone';
  // A session that computer ended stays ended: nothing reopens it.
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

/**
 * A paired change its computer didn't answer in time (CAN-8536): it may
 * still have been made there, so nothing says it failed. The view is read
 * again under the "Couldn't confirm that change" notice, which can't take
 * the worktree's notice from a chat no longer open.
 */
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
