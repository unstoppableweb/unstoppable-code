/**
 * How a chat-tab selection came about, reported alongside the chat id so the
 * shell's URL sync (REG-3030) can tell the user's picks from the rest.
 */
export interface ChatSelectionChange {
  /**
   * Not the user's pick: a restored panel, a rolled-back create, or a closed
   * tab's neighbor. The URL is replaced rather than given a history entry.
   */
  readonly automatic?: boolean;
}

/** Handler for a chat-tab selection; the chat id is absent on a deselect. */
export type ChatSelectionChangeHandler = (
  chatId: string | undefined,
  change?: ChatSelectionChange,
) => void;
