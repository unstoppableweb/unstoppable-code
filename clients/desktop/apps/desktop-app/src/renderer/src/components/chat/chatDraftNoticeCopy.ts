import { brandText } from '@/lib/brand';

export const DRAFT_RESTORE_FAILED_TITLE = "Couldn't restore your draft.";
export const DRAFT_RESTORE_FAILED_MESSAGE =
  "The text saved in this chat couldn't be read.";

export const DRAFT_SAVE_FAILED_TITLE = "Couldn't save your draft.";
export function draftSaveFailedMessage(): string {
  return `It's kept while ${brandText.appName} is open, but won't be restored after you quit.`;
}

// Both notices sit in the composer's notice stack beside others with their
// own Dismiss buttons, so the accessible name says which one this is.
export const DRAFT_NOTICE_DISMISS_LABEL = 'Dismiss draft notice';

// A Bot's handoff (CAN-9556 Rule D2) that didn't fit beside this chat's
// draft. Static copy: it names neither the task nor the draft, so nothing
// here needs the replay mask.
export const DRAFT_HANDOFF_WAITING_TITLE = 'A handoff is waiting.';
export const DRAFT_HANDOFF_WAITING_MESSAGE =
  "It doesn't fit with this draft. Shorten the draft, then try again.";
export const DRAFT_HANDOFF_WAITING_RETRY = 'Try again';
