export const PIPELINE_ASSISTANT_NEW_CHAT_EVENT =
  'canopy:pipelines-new-assistant-chat';

/** The `workflowEditKey` of the item that asked for a new chat. */
let pendingNewChatItemKey: string | null = null;

/**
 * Asks the Pipeline Assistant to start a new chat, for a new workflow
 * (CAN-4319) or an opened saved one. Ask before the edit view's assistant
 * picks its chat: it takes the request as soon as its chats have loaded,
 * before its composer can be typed in, so nothing typed lands in a chat it
 * then replaces. A mounted, loaded edit view handles the event; one that
 * mounts later takes the pending request. Withdraw it with
 * {@link consumePipelineAssistantNewChatRequest} when the workflow does not
 * open. A request for `itemKey` applies only while that item is shown, so one
 * left behind (its edit view failed to load or closed first) never moves a
 * later item's chat.
 */
export function requestPipelineAssistantNewChat(itemKey: string): void {
  pendingNewChatItemKey = itemKey;
  window.dispatchEvent(new CustomEvent(PIPELINE_ASSISTANT_NEW_CHAT_EVENT));
}

/**
 * Takes the pending new-chat request for the shown item, or clears the slot
 * when no item is specified. The previous editor can still be mounted when
 * a request for the next editor is queued.
 */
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

/**
 * Puts the cursor in the shown Pipeline Assistant's composer, for a prompt
 * that points at the assistant (CAN-4319): the edit view's assistant is the
 * only composer on the page while a workflow is open.
 */
export function focusPipelineAssistantComposer(): void {
  document.dispatchEvent(new CustomEvent('canopy:focus-chat-input'));
}
