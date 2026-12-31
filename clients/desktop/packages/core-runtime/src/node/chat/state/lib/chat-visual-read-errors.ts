export type ChatVisualReadFailureReason = 'not_found' | 'invalid_state';

export class ChatVisualReadError extends Error {
  public constructor(public readonly reason: ChatVisualReadFailureReason) {
    super(
      reason === 'not_found'
        ? 'Chat visual not found.'
        : 'Chat visual failed integrity validation.',
    );
    this.name = 'ChatVisualReadError';
  }
}
