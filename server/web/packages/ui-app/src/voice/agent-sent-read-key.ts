const AGENT_SENT_READ_KEY_SUFFIX = ':agent-sent';

export function agentSentReadKey(messageId: string): string {
  return `${messageId}${AGENT_SENT_READ_KEY_SUFFIX}`;
}

export function agentSentReadKeyMessageId(key: string | null): string | null {
  return key?.endsWith(AGENT_SENT_READ_KEY_SUFFIX)
    ? key.slice(0, -AGENT_SENT_READ_KEY_SUFFIX.length)
    : null;
}
