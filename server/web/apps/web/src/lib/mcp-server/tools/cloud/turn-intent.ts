import type { ConversationAcceptedTurn } from '@/lib/cloud/conversation-v2-wire';
import { priorSessionTurn } from '@/lib/cloud/cloud-conversation-service';
import {
  chatLineageSessionIds,
  type OwnedChat,
} from '@/lib/cloud/cloud-service';
import type { ServerAuthorizedToolContext } from '../../types';
import { moveCloudTurnProvenanceSession } from './turn-provenance';

export type CloudTurnIntentStanding =
  | { readonly kind: 'send' }
  | { readonly kind: 'accepted'; readonly receipt: ConversationAcceptedTurn }
  | { readonly kind: 'unknown' };

export async function reconcileCloudTurnIntent(
  context: ServerAuthorizedToolContext,
  input: {
    readonly chat: OwnedChat;
    readonly clientRequestId: string;
    readonly recordedSessionId: string;
  },
): Promise<CloudTurnIntentStanding> {
  const { chat, clientRequestId, recordedSessionId } = input;
  if (recordedSessionId === chat.coreAgentSessionId) return { kind: 'send' };
  const sessions = await chatLineageSessionIds(chat);
  if (!sessions.includes(recordedSessionId)) return { kind: 'unknown' };
  const prior = await priorSessionTurn(
    chat,
    recordedSessionId,
    clientRequestId,
  );
  if (prior === 'open') return { kind: 'unknown' };
  if (prior !== null) return { kind: 'accepted', receipt: prior };
  await moveCloudTurnProvenanceSession(context, {
    chatExternalId: chat.chatId,
    clientRequestId,
    fromSessionId: recordedSessionId,
    toSessionId: chat.coreAgentSessionId,
  });
  return { kind: 'send' };
}
