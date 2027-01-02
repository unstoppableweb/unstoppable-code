export class MessageSavedWithoutTurnError extends Error {
  readonly acceptedAt = new Date().toISOString();

  constructor(
    readonly userMessageId: string,
    cause: unknown,
  ) {
    const reason = cause instanceof Error ? cause.message.trim() : '';
    super(
      `The message is in the chat, but its turn may not have started. Check the chat before you send it again.${reason && ` The reason: ${reason}`}`,
    );
    this.name = 'MessageSavedWithoutTurnError';
    Object.defineProperty(this, 'cause', { value: cause });
  }
}
