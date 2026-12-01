import { createHash } from 'node:crypto';
import { getCoreFacade } from '@/lib/agentic-core/core-facade';
import { loadOwnedConversation } from '@/lib/cloud/cloud-conversation-service';
import type { OwnedChat } from '@/lib/cloud/cloud-service';
import {
  parseConversationSnapshot,
  type ConversationSnapshot,
  type ConversationTurn,
} from '@/lib/cloud/conversation-v2-wire';
import { conversationTurnIdOf } from '@/lib/cloud/core-wire';
import type { ServerAuthorizedToolContext } from '../../types';
import { deterministicCloudWriteId } from '../../cloud-write-receipts';

export async function loadManagedConversationSnapshot(
  chat: OwnedChat,
): Promise<ConversationSnapshot> {
  return parseConversationSnapshot(await loadOwnedConversation(chat));
}

export function queuedTurnInSnapshot(
  snapshot: ConversationSnapshot,
  turnId: string,
): ConversationTurn | null {
  return (
    snapshot.turns.find(
      (turn) => turn.turnId === turnId && turn.status === 'QUEUED',
    ) ?? null
  );
}

export async function activeConversationSourceKey(
  chat: OwnedChat,
  snapshot: ConversationSnapshot,
): Promise<string | null> {
  const session = await getCoreFacade().getAgentSession(
    chat.accountId,
    chat.coreAgentSessionId,
  );
  if (
    session.id !== chat.coreAgentSessionId ||
    snapshot.sessionId !== session.id ||
    session.protocolVersion !== 2 ||
    typeof session.activeTurnId !== 'string'
  ) {
    return null;
  }

  const runningTurns = snapshot.turns.filter(
    (turn) => turn.status === 'RUNNING' && turn.historySegment === undefined,
  );
  const [runningTurn] = runningTurns;
  if (
    runningTurns.length !== 1 ||
    runningTurn === undefined ||
    conversationTurnIdOf(session.activeTurnId) !== runningTurn.turnId
  ) {
    return null;
  }
  return session.activeTurnId;
}

export function managedQueueCommandId(
  context: ServerAuthorizedToolContext,
  input: {
    readonly toolName: string;
    readonly operationKey: string;
    readonly action: 'edit' | 'cancel' | 'promote';
    readonly stateVersion: string;
    readonly sourceKey?: string;
  },
): string {
  const digest = createHash('sha256')
    .update(input.action)
    .update('\0')
    .update(input.stateVersion)
    .update('\0')
    .update(input.sourceKey ?? '')
    .digest('hex');
  return deterministicCloudWriteId(context, {
    toolName: input.toolName,
    operationKey: input.operationKey,
    purpose: `command:${digest}`,
  });
}
