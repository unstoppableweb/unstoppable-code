export interface ChatSelectionChange {
  readonly automatic?: boolean;
}

export type ChatSelectionChangeHandler = (
  chatId: string | undefined,
  change?: ChatSelectionChange,
) => void;
