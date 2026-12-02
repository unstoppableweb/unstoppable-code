import { toAppError } from '@canopy/protocol/app-errors';
import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import { chatStoreApi } from './store-ref';
import { chatScopeKey } from './revisioned-sync';
import { CHAT_STATE_UNCONFIRMED_NOTICE } from './revisioned-copy';
import { refreshChatScopeRevisioned } from './slices/revisioned';
import { worktreeKey } from './utils';
import {
  isPairedAccountUnconfirmed,
  type PairedFenceToken,
} from './paired-computer/account-generation';
import { waitForPairedAccountConfirmation } from './paired-computer';

/** Whether a paired call failed because its computer didn't answer in time. */
export function isPairedCallTimeout(error: unknown): boolean {
  return (
    toAppError(resolveClientAppError(error))?.code ===
    'external.remote_request_timed_out'
  );
}

/**
 * A paired change its computer didn't answer in time (CAN-8536): it may
 * still have been made there, so nothing says it failed. The view is read
 * again under the "Couldn't confirm that change" notice. As a paired
 * refusal does, it waits for an account check under way, then writes nothing
 * if its fence moved or its chat closed, so it can't take the worktree's
 * notice from a chat still open (CAN-8368).
 */
export async function showUnconfirmedPairedChange(
  fence: PairedFenceToken,
  target: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  },
): Promise<void> {
  if (
    isPairedAccountUnconfirmed() &&
    !(await waitForPairedAccountConfirmation())
  )
    return;
  const state = chatStoreApi().getState();
  if (
    !fence.isCurrent() ||
    state.worktreeChats[worktreeKey(target)]?.tabs.some(
      (tab) => tab.id === target.chatId,
    ) !== true
  )
    return;
  chatStoreApi().setState((current) => ({
    chatStateNotices: {
      ...current.chatStateNotices,
      [chatScopeKey(target.projectId, target.worktreeId)]: {
        kind: 'unconfirmed',
        message: CHAT_STATE_UNCONFIRMED_NOTICE,
      },
    },
  }));
  refreshChatScopeRevisioned(target.projectId, target.worktreeId);
}
