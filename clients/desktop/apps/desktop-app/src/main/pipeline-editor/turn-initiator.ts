import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';

/**
 * Who started a workflow assistant turn: the person, or something acting
 * without them (an automation, a watcher, another agent's message, or a
 * retry or resume main started). The assistant's edits count as the person's
 * only in a turn they started (2026-12-02 workflow assistant authorship
 * plan).
 */

/**
 * Whether a workflow assistant input is the person's own: it carries none
 * of the trusted markers main sets on input it sends for someone else, which
 * untrusted ingress rejects, and its initiation source is the person's.
 * Anything else, including an unknown source, is not (fail closed).
 */
export function isPersonWorkflowAssistantInput(
  request: ChatSendMessageRequest,
): boolean {
  const hiddenKind = request.hiddenContext?.kind;
  return (
    (request.initiationSource === undefined ||
      request.initiationSource === 'user') &&
    request.agentSent === undefined &&
    request.agentSenderProvenance === undefined &&
    request.agentSendSetup === undefined &&
    request.watcherFired === undefined &&
    request.watcherDeliveryId === undefined &&
    request.managedDelegationDeliveryId === undefined &&
    request.delegationNoticeBatchId === undefined &&
    request.internalRow === undefined &&
    request.nativeAutomationRunInputId === undefined &&
    request.automationName === undefined &&
    request.turnOverride === undefined &&
    request.autoResume === undefined &&
    request.resumesInterruptedTurn === undefined &&
    request.remoteInput === undefined &&
    hiddenKind !== 'canopy-watcher-event' &&
    hiddenKind !== 'agent-sender-context'
  );
}

/** The most person-sent message ids kept per assistant chat. */
const PERSON_MESSAGES_KEPT = 32;

/** Per assistant chat: ids of the messages the person sent it. */
const personMessages = new Map<string, string[]>();

/**
 * Records an input entering assistant chat `chatId`. The person's own input
 * records its message id, so the turn it roots is theirs. Input from anyone
 * else forgets every id recorded for the chat, so a person's turn it joins
 * or follows never lends it their authority (fail closed).
 */
export function noteWorkflowAssistantInput(
  chatId: string,
  userMessageId: string,
  person: boolean,
): void {
  if (!person) {
    personMessages.delete(chatId);
    return;
  }
  const ids = (personMessages.get(chatId) ?? []).filter(
    (id) => id !== userMessageId,
  );
  ids.push(userMessageId);
  personMessages.set(chatId, ids.slice(-PERSON_MESSAGES_KEPT));
}

/**
 * Whether the turn rooted at `turnUserMessageId` in assistant chat `chatId`
 * is the person's: its root is a message they sent. A turn main never
 * dispatched, such as a provider's own wakeup, has no recorded root and is
 * not (fail closed), nor is one whose root is unknown.
 */
export function isPersonWorkflowAssistantTurn(
  chatId: string,
  turnUserMessageId: string | undefined,
): boolean {
  return (
    turnUserMessageId !== undefined &&
    personMessages.get(chatId)?.includes(turnUserMessageId) === true
  );
}
