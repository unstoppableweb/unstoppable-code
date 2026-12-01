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

/**
 * Where a keyed request stands against the chat's current session. An intent
 * recorded on an earlier session of the chat (the chat was continued since)
 * is answered by that session: the turn it accepted, or, once it ended
 * without accepting the request, the intent moves to the current session and
 * the request is sent there. Anything else stays unknown, never resent.
 */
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
  // The lineage keeps the session a Core continue left, which the transcript
  // chain does not, so an intent recorded there before the move still resolves.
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
