import { createHash } from 'node:crypto';
import type {
  ChatCommandRequest,
  ChatCommandResult,
} from '@canopy/desktop-shared/types';
import type { DispatchChatCommandOptions } from './core-chat-command-adapter';
import {
  PAIRED_CREATE_REVOKED_REASON,
  PAIRED_RESTORE_GUARD_PREFIX,
} from './paired-create-owner-responder';
import { restoreUnderCheck } from './paired-restore-dispatch';
import {
  remoteSettingsRefusal,
  REMOTE_SETTINGS_REVOKED_REASON,
} from './remote-chat-settings-dispatch';

export async function restoreThreadChatOnDaemon(
  request: ChatCommandRequest,
  chatId: string,
  {
    canCommit,
    refusal,
    options,
  }: {
    readonly canCommit: () => boolean;
    readonly refusal: () => Promise<string | null>;
    readonly options: DispatchChatCommandOptions;
  },
): Promise<ChatCommandResult> {
  const { projectId, worktreeId, commandId } = request;
  if (!canCommit())
    return remoteSettingsRefusal(request, REMOTE_SETTINGS_REVOKED_REASON);
  const early = await refusal();
  if (early !== null) return remoteSettingsRefusal(request, early);
  const result = await restoreUnderCheck({
    chat: { projectId, worktreeId, chatId },
    commandId,
    guardId: `${PAIRED_RESTORE_GUARD_PREFIX}${createHash('sha256')
      .update(JSON.stringify([projectId, worktreeId, chatId, commandId]))
      .digest('hex')}`,
    check: { canCommit, verify: refusal },
    keepsActiveTab: true,
    options,
  });
  if (!('refusedHere' in result)) return result;
  return remoteSettingsRefusal(
    request,
    result.refusedHere === PAIRED_CREATE_REVOKED_REASON
      ? REMOTE_SETTINGS_REVOKED_REASON
      : result.refusedHere,
  );
}
