const answeredMessages = new WeakMap<object, string>();

export function attachAnsweredMessageId(data: object, messageId: string): void {
  answeredMessages.set(data, messageId);
}

export function getAnsweredMessageId(data: unknown): string | undefined {
  return typeof data === 'object' && data !== null
    ? answeredMessages.get(data)
    : undefined;
}
