export const PIPELINE_ASSISTANT_NEW_CHAT_EVENT =
  'canopy:pipelines-new-assistant-chat';

let pendingNewChatItemKey: string | null = null;

export function requestPipelineAssistantNewChat(itemKey: string): void {
  pendingNewChatItemKey = itemKey;
  window.dispatchEvent(new CustomEvent(PIPELINE_ASSISTANT_NEW_CHAT_EVENT));
}

export function consumePipelineAssistantNewChatRequest(
  shownItemKey?: string,
): boolean {
  if (
    pendingNewChatItemKey === null ||
    (shownItemKey !== undefined && pendingNewChatItemKey !== shownItemKey)
  )
    return false;
  pendingNewChatItemKey = null;
  return true;
}

export function focusPipelineAssistantComposer(): void {
  document.dispatchEvent(new CustomEvent('canopy:focus-chat-input'));
}
