// User-facing copy for the revisioned chat-state recovery states (frontend
// plan, "Required UI Behavior"). Central so tests, the store, and the UI all
// render the exact approved strings.

/** Toast shown while a delta gap forces a one-shot snapshot refresh. */
export const CHAT_STATE_REFRESHING_TOAST = 'Chat state changed. Refreshing…';

/** Inline error heading when the gap-recovery refresh fails. */
export const CHAT_STATE_REFRESH_ERROR_HEADING = 'Couldn’t refresh this chat';

/** Inline error helper below the heading. */
export const CHAT_STATE_REFRESH_ERROR_HELPER =
  'Your last loaded transcript is still shown.';

/** Heading when a task's chats never loaded, so there is no transcript to keep. */
export const CHAT_STATE_LOAD_ERROR_HEADING = 'Couldn’t load this task’s chats';

/** Inline error action label. */
export const CHAT_STATE_REFRESH_RETRY_LABEL = 'Try again';

/**
 * Shown when a destructive command was rejected as stale (conflict). The
 * notice leads with `CHAT_STATE_CONFLICT_TITLE` and this message follows it
 * on the same line.
 */
export const CHAT_STATE_CONFLICT_TITLE = 'Chat changed elsewhere';
export const CHAT_STATE_CONFLICT_NOTICE = 'Your view has been refreshed.';

/**
 * Message of every chat-change failure notice. Same title-then-message shape
 * as the conflict notice; the title names what didn't happen.
 */
export const CHAT_STATE_COMMAND_FAILED_NOTICE = 'Try again.';

/**
 * Fallback title for a failure with no specific one: a snapshot's recovery
 * error, or a record written before titles existed. A user-made change names
 * itself with one of the titles below instead.
 */
export const CHAT_STATE_COMMAND_FAILED_TITLE = 'Change not saved';

// Titles for the user-made chat changes a `failureNotice` names. Each says
// what didn't happen, in sentence case, with no trailing period.
export const CHAT_RENAME_FAILED_TITLE = 'Name not saved';
export const CHAT_TAB_ORDER_FAILED_TITLE = 'Tab order not saved';
export const CHAT_CLOSE_FAILED_TITLE = 'Chat not closed';
export const CHAT_CREATE_FAILED_TITLE = 'Chat not created';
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
/** A tracked plan whose proposal couldn't be recorded. */
export const CHAT_PLAN_SAVE_FAILED_TITLE = 'Plan not saved';
/** A paired chat's plan approval that changed nothing on that computer. */
export const CHAT_PLAN_APPROVE_FAILED_TITLE = 'Plan not approved';
/** A paired chat's plan approved there, whose work didn't start. */
export const CHAT_PLAN_START_FAILED_TITLE = 'Work not started';

/**
 * Shown when a cloud change's answer never came, so it may have landed: the
 * view was read again, and nothing says it failed (CAN-7196).
 */
export const CHAT_STATE_UNCONFIRMED_TITLE = "Couldn't confirm that change";
export const CHAT_STATE_UNCONFIRMED_NOTICE = 'Your view has been refreshed.';
