import { isDeepStrictEqual } from 'node:util';
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';

type SenderFacts = Pick<
  ChatSendMessageRequest,
  'agentSent' | 'agentSenderProvenance' | 'hiddenContext'
>;

type MessageTarget = Pick<
  ChatSendMessageRequest,
  'projectId' | 'worktreeId' | 'chatId' | 'userMessageId'
>;

const first = new Map<string, SenderFacts>();
const MAX_FIRST_FACTS = 256;

const messageKey = ({
  projectId,
  worktreeId,
  chatId,
  userMessageId,
}: MessageTarget): string =>
  JSON.stringify([projectId, worktreeId, chatId, userMessageId]);

function identity({
  agentSent,
  agentSenderProvenance,
  hiddenContext,
}: SenderFacts): unknown {
  return structuredClone({
    sender: agentSent && 'sender' in agentSent ? agentSent.sender : agentSent,
    provenance: { ...agentSenderProvenance, capturedAt: undefined },
    hiddenContext,
  });
}

export function withFirstSenderFacts(
  message: ChatSendMessageRequest,
): ChatSendMessageRequest {
  const { agentSent, agentSenderProvenance, hiddenContext } = message;
  const facts = { agentSent, agentSenderProvenance, hiddenContext };
  const key = messageKey(message);
  const known = first.get(key);
  if (!known) {
    first.set(key, facts);
    for (const oldest of first.keys()) {
      if (first.size <= MAX_FIRST_FACTS) break;
      first.delete(oldest);
    }
    return message;
  }
  return isDeepStrictEqual(identity(known), identity(facts))
    ? { ...message, ...known }
    : message;
}

export function forgetFirstSenderFacts(message: MessageTarget): void {
  first.delete(messageKey(message));
}
