export const INSERT_CHAT_TEXT_EVENT = 'canopy:insert-chat-text';

export interface InsertChatTextDetail {
  text: string;
  targetTabId?: string;
  targetChatId?: string;
  stagingId?: string;
  persist?: boolean;
  files?: readonly string[];
  compact?: boolean;
  markHandled?: () => void;
  markFailed?: (error: unknown) => void;
}

export function isInsertChatTextDetail(
  value: unknown,
): value is InsertChatTextDetail {
  if (typeof value !== 'object' || value === null) return false;
  if (
    'markFailed' in value &&
    value.markFailed !== undefined &&
    typeof value.markFailed !== 'function'
  )
    return false;
  if (
    'stagingId' in value &&
    value.stagingId !== undefined &&
    typeof value.stagingId !== 'string'
  )
    return false;
  if (
    'persist' in value &&
    value.persist !== undefined &&
    typeof value.persist !== 'boolean'
  )
    return false;
  if (
    'compact' in value &&
    value.compact !== undefined &&
    typeof value.compact !== 'boolean'
  )
    return false;
  if (
    'files' in value &&
    value.files !== undefined &&
    !(
      Array.isArray(value.files) &&
      value.files.every((file: unknown) => typeof file === 'string')
    )
  )
    return false;
  if (!('text' in value) || typeof value.text !== 'string') return false;
  if (
    'targetTabId' in value &&
    value.targetTabId !== undefined &&
    typeof value.targetTabId !== 'string'
  ) {
    return false;
  }
  if (
    'targetChatId' in value &&
    value.targetChatId !== undefined &&
    typeof value.targetChatId !== 'string'
  )
    return false;
  return (
    !('markHandled' in value) ||
    value.markHandled === undefined ||
    typeof value.markHandled === 'function'
  );
}

export function insertChatTextIsFor(
  detail: InsertChatTextDetail,
  composer: {
    readonly chatId: string | undefined;
    readonly ownChatOnly: boolean;
  },
): boolean {
  if (composer.ownChatOnly)
    return (
      composer.chatId !== undefined && detail.targetChatId === composer.chatId
    );
  return (
    detail.targetChatId === undefined || detail.targetChatId === composer.chatId
  );
}

export function requestChatComposerText(input: {
  readonly chatId: string;
  readonly text: string;
}): boolean {
  if (input.text.length === 0 || typeof document === 'undefined') return false;
  let handled = false;
  const detail: InsertChatTextDetail = {
    text: input.text,
    targetTabId: input.chatId,
    targetChatId: input.chatId,
    markHandled: (): void => {
      handled = true;
    },
  };
  document.dispatchEvent(new CustomEvent(INSERT_CHAT_TEXT_EVENT, { detail }));
  return handled;
}
