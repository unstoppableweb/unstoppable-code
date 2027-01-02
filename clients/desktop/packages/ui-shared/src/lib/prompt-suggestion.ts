export interface PromptSuggestion {
  text: string;
  turnUserMessageId: string;
}

export interface PromptSuggestionOfferInput {
  suggestion: PromptSuggestion | null | undefined;
  dismissed: boolean;
  latestUserMessageId: string | undefined;
  draftEmpty: boolean;
  showsDefaultPlaceholder: boolean;
  hasQueuedMessages?: boolean;
}

export function offeredPromptSuggestion(
  input: PromptSuggestionOfferInput,
): string | null {
  const { suggestion } = input;
  if (
    !suggestion ||
    input.dismissed ||
    !input.draftEmpty ||
    !input.showsDefaultPlaceholder ||
    input.hasQueuedMessages === true ||
    input.latestUserMessageId !== suggestion.turnUserMessageId
  )
    return null;
  return suggestion.text;
}

export interface PromptSuggestionKeyEvent {
  key: string;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
  isComposing?: boolean;
}

export function promptSuggestionKeyAction(
  event: PromptSuggestionKeyEvent,
  offered: boolean,
): 'accept' | 'dismiss' | null {
  if (
    !offered ||
    event.isComposing === true ||
    event.shiftKey ||
    event.altKey ||
    event.metaKey ||
    event.ctrlKey
  )
    return null;
  if (event.key === 'Tab') return 'accept';
  if (event.key === 'Escape') return 'dismiss';
  return null;
}
