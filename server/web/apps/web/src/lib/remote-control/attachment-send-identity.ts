const attempts = new Map<string, string>();

export class AttachmentSendDiscardedError extends Error {
  constructor(readonly reason: 'cancelled' | 'interrupted') {
    super('Portal queued send was discarded before delivery.');
    this.name = 'AttachmentSendDiscardedError';
  }
}

export function attachmentSendIdentity(
  scope: readonly (string | null | undefined)[],
  signature: string,
  createId: () => string,
): { key: string; userMessageId: string } {
  const key = JSON.stringify([scope, signature]);
  const existing = attempts.get(key);
  if (existing) return { key, userMessageId: existing };
  if (attempts.size >= 512)
    throw new Error(
      'Too many pending attachment sends. Retry an earlier send.',
    );
  const userMessageId = createId();
  attempts.set(key, userMessageId);
  return { key, userMessageId };
}

export function completeAttachmentSendIdentity(key: string): void {
  attempts.delete(key);
}

export function rebindAttachmentSendIdentity(
  key: string,
  scope: readonly (string | null | undefined)[],
  signature: string,
): string {
  const userMessageId = attempts.get(key);
  const targetKey = JSON.stringify([scope, signature]);
  if (userMessageId !== undefined && key !== targetKey) {
    attempts.delete(key);
    attempts.set(targetKey, userMessageId);
  }
  return targetKey;
}
