const PERSON_MESSAGES_KEPT = 32;

const personMessages = new Map<string, string[]>();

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

export function isPersonWorkflowAssistantTurn(
  chatId: string,
  turnUserMessageId: string | undefined,
): boolean {
  return (
    turnUserMessageId !== undefined &&
    personMessages.get(chatId)?.includes(turnUserMessageId) === true
  );
}
