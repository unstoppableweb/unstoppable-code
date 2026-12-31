import { brandText } from '@/lib/brand';

export const DRAFT_RESTORE_FAILED_TITLE = "Couldn't restore your draft.";
export const DRAFT_RESTORE_FAILED_MESSAGE =
  "The text saved in this chat couldn't be read.";

export const DRAFT_SAVE_FAILED_TITLE = "Couldn't save your draft.";
export function draftSaveFailedMessage(): string {
  return `It's kept while ${brandText.appName} is open, but won't be restored after you quit.`;
}

export const ACCOUNT_NOT_READ = "Your account couldn't be read. Try again.";

export const DRAFT_NOTICE_DISMISS_LABEL = 'Dismiss draft notice';

export const DRAFT_HANDOFF_WAITING_TITLE = 'A handoff is waiting.';
export const DRAFT_HANDOFF_WAITING_MESSAGE =
  "It doesn't fit with this draft. Shorten the draft, then try again.";
export const DRAFT_HANDOFF_WAITING_RETRY = 'Try again';

export const EARLIER_SEND_WAITING =
  'Waiting for your earlier message to be sent';
export const EARLIER_SEND_WAITING_SEND = 'Send now';
export const EARLIER_SEND_WAITING_SCHEDULE = 'Schedule now';

export const RETURNED_TOO_LONG_TITLE = "Your message wasn't sent.";
export const returnedTooLongMessage = (reason?: string): string =>
  `${reason ? `${reason.trim()} ` : ''}It's too long to go back to the message box. Copy it to keep it.`;
export const RETURNED_TOO_LONG_DISCARD = 'Discard';
export const RETURNED_TOO_LONG_COPY = 'Copy message';
export const RETURNED_TOO_LONG_COPIED = 'Copied';
export const RETURNED_TOO_LONG_COPY_FAILED = "Couldn't copy your message.";
