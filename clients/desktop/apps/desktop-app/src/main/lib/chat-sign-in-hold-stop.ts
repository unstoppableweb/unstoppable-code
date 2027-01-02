import { suppressCodexAuthenticationRecovery } from '@canopy/core-runtime/node/agent/session';
import type { ChatCancelIpcRequest } from '@canopy/desktop-shared/types';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { isDaemonRoutableChatWriteCaller } from '../canopy-runtime/daemon-routable-caller';
import { assertWritableScope } from './read-only-scope';
import { validateId } from './validation';

export async function endSignInHoldForStop(
  req: ChatCancelIpcRequest,
  deps: {
    readonly caller: CanopyCallerDescriptor | undefined;
    readonly oneWindow: boolean;
  },
): Promise<boolean> {
  if (
    req.expectedUserMessageId !== undefined ||
    deps.oneWindow ||
    !isDaemonRoutableChatWriteCaller(deps.caller)
  )
    return false;
  const { projectId, worktreeId, chatId } = req;
  assertWritableScope(projectId);
  validateId(projectId, 'projectId');
  validateId(worktreeId, 'worktreeId');
  validateId(chatId, 'chatId');
  return suppressCodexAuthenticationRecovery({ projectId, worktreeId, chatId });
}
