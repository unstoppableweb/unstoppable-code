const AGENT_SENT_READ_KEY_SUFFIX = ':agent-sent';

/**
 * The Read aloud key of an agent-sent message's footer: stable for the
 * message whatever run it is in, and apart from its turn's reply key.
 */
export function agentSentReadKey(messageId: string): string {
  return `${messageId}${AGENT_SENT_READ_KEY_SUFFIX}`;
}

/** The message an {@link agentSentReadKey} names, or null for another key. */
export function agentSentReadKeyMessageId(key: string | null): string | null {
  return key?.endsWith(AGENT_SENT_READ_KEY_SUFFIX)
    ? key.slice(0, -AGENT_SENT_READ_KEY_SUFFIX.length)
    : null;
}
