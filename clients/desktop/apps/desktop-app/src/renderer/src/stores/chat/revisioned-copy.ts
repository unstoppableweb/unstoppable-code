import type { IpcOperationFailure } from '@canopy/desktop-shared/ipc/app-error-rejection';
import type { ChatCommand } from '@canopy/desktop-shared/types';
import { CHAT_STEER_NOTICES } from '@canopy/protocol/remote-control/shell/input-delivery';

import { resolveIpcOperationFailure } from '../../lib/ipc-operation-failure';

export function chatCloseRecovery(error: unknown): string | undefined {
  switch (resolveIpcOperationFailure(error)?.code) {
    case 'core.chat.close.stillClosing':
      return 'This chat is still closing. Try again in a moment.';
    case 'core.chat.close.updateRequired':
      return 'Update the other desktop app.';
    case 'core.chat.close.cleanupPending':
      return 'Reconnect the desktop app to finish secret cleanup. If cleanup still stalls, contact support.';
    case 'core.chat.close.storageUnavailable':
      return 'Check free space and write permissions for the data folder.';
    case 'core.chat.close.storageDamaged':
      return 'Secret cleanup data is damaged. Keep the files and contact support.';
    default:
      return undefined;
  }
}

export const CHAT_STATE_REFRESHING_TOAST = 'Chat state changed. Refreshing…';

export const CHAT_STATE_REFRESH_ERROR_HEADING = 'Couldn’t refresh this chat';

export const CHAT_STATE_REFRESH_ERROR_HELPER =
  'Your last loaded transcript is still shown.';

export const CHAT_STATE_LOAD_ERROR_HEADING = 'Couldn’t load this task’s chats';

export const CHAT_STATE_REFRESH_RETRY_LABEL = 'Try again';

export const CHAT_STATE_CONFLICT_TITLE = 'Chat changed elsewhere';
export const CHAT_STATE_CONFLICT_NOTICE = 'Your view has been refreshed.';

export const CHAT_STATE_COMMAND_FAILED_NOTICE = 'Try again.';

export function chatCommandFailureMessage(
  command: ChatCommand['type'],
  failure?: IpcOperationFailure,
): string {
  const notice =
    command === 'chat.steer_queued_message' &&
    failure?.status === 'failed_precondition'
      ? CHAT_STEER_NOTICES.find(({ code }) => code === failure.code)
      : undefined;
  return notice?.message ?? CHAT_STATE_COMMAND_FAILED_NOTICE;
}

export const CHAT_STATE_COMMAND_FAILED_TITLE = 'Change not saved';

export const CHAT_RENAME_FAILED_TITLE = 'Name not saved';
export const CHAT_TAB_ORDER_FAILED_TITLE = 'Tab order not saved';
export const CHAT_CLOSE_FAILED_TITLE = 'Chat not closed';
export const CHAT_CREATE_FAILED_TITLE = 'Chat not created';
export const UNSAVED_CHAT_IN_WINDOW_NOTICE =
  'Your draft is still in this window.';
export const UNSAVED_CHAT_KEPT_NOTICE =
  'Your draft is kept on this computer. The chat is created when the background service is back.';
export const UNSAVED_CHAT_NOT_KEPT_NOTICE =
  "This computer couldn't keep a copy. Copy your text before you reload or quit.";
export const CHAT_FORK_FAILED_TITLE = 'Chat not forked';
export const CHAT_FILE_TAB_FAILED_TITLE = 'File tab not updated';
export const CHAT_AUTO_ARCHIVE_FAILED_TITLE = 'Auto-archive not changed';
export const CHAT_READ_STATE_FAILED_TITLE = 'Read state not saved';
export const CHAT_MODEL_FAILED_TITLE = 'Model not changed';
export const CHAT_PLUGINS_FAILED_TITLE = 'Plugins not changed';
export const CHAT_VIEW_FAILED_TITLE = 'View not changed';
export const CHAT_REPOSITORY_FAILED_TITLE = 'Repository not changed';
export const CHAT_BILLING_FAILED_TITLE = 'Billing choice not saved';
export const CHAT_SCHEDULE_FAILED_TITLE = 'Schedule not saved';
export const CHAT_QUESTION_DISMISS_FAILED_TITLE = 'Question not dismissed';
export const CHAT_STEER_FAILED_TITLE = 'Message not steered';
export const CHAT_PLAN_SEND_FAILED_TITLE = 'Plan not sent';
export const CHAT_MESSAGE_SEND_FAILED_TITLE = 'Message not sent';
export const CHAT_PLAN_SAVE_FAILED_TITLE = 'Plan not saved';
export const CHAT_PLAN_APPROVE_FAILED_TITLE = 'Plan not approved';
export const CHAT_PLAN_START_FAILED_TITLE = 'Work not started';

export const CHAT_STATE_UNCONFIRMED_TITLE = "Couldn't confirm that change";
export const CHAT_STATE_UNCONFIRMED_NOTICE = 'Your view has been refreshed.';
