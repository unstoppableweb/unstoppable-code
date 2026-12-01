export interface ChatSendReceiptIdentity {
  readonly commandId: string;
  readonly payload: unknown;
}

export interface ChatSendReceipt {
  readonly chatId: string;
  readonly result: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function readChatSendReceipt(
  value: unknown,
  identity: ChatSendReceiptIdentity,
): ChatSendReceipt | null {
  if (!isRecord(value) || value.ok === false) return null;
  const payload = isRecord(identity.payload) ? identity.payload : {};
  const expectedChatId = payload.chatId;
  const expectedMessageId = payload.userMessageId;
  if (
    (expectedChatId !== undefined && !isIdentifier(expectedChatId)) ||
    (expectedMessageId !== undefined && !isIdentifier(expectedMessageId))
  )
    return null;

  if ('outcome' in value) {
    if (
      (value.outcome !== 'applied' && value.outcome !== 'already_applied') ||
      value.commandId !== identity.commandId ||
      typeof value.revision !== 'number' ||
      !Number.isSafeInteger(value.revision) ||
      value.revision < 0 ||
      !isIdentifier(value.entityId) ||
      !isIdentifier(value.messageId) ||
      (expectedChatId !== undefined && value.entityId !== expectedChatId) ||
      (expectedMessageId !== undefined &&
        value.messageId !== expectedMessageId) ||
      (value.chatId !== undefined && value.chatId !== value.entityId) ||
      (value.userMessageId !== undefined &&
        value.userMessageId !== value.messageId)
    )
      return null;
    return { chatId: value.entityId, result: value };
  }

  // Older (`ok`/`chatId`) receipts come from desktops that ignore the
  // requested `userMessageId` and mint their own. Only a receipt with
  // `outcome` echoes the requested id, so a differing id here is not a failed
  // send; rejecting it would roll back a delivered turn and invite a resend.
  if (
    value.ok !== true ||
    !isIdentifier(value.chatId) ||
    (expectedChatId !== undefined && value.chatId !== expectedChatId) ||
    (value.userMessageId !== undefined && !isIdentifier(value.userMessageId))
  )
    return null;
  return { chatId: value.chatId, result: value };
}
