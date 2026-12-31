import 'server-only';
import type { Prisma } from '../../../generated/client';
import { CoreApiError, getCoreFacade } from '@/lib/agentic-core/core-facade';
import { maybeParseConversationCoreError } from '@/lib/cloud/conversation-v2-wire';
import {
  commandOwnedConversationTurn,
  loadOwnedConversationSnapshot,
} from '@/lib/cloud/cloud-conversation-service';
import {
  setChatLifecycle,
  setChatLifecycleIn,
} from '@/lib/cloud/cloud-lifecycle-service';
import {
  closeChatTab,
  closeChatTabIn,
  interruptChatTurn,
  type OwnedChat,
} from '@/lib/cloud/cloud-service';

export interface ArchivableChatRow {
  readonly externalId: string;
  readonly taskChatExternalId: string | null;
  readonly archivedAt: Date | null;
}

export async function archiveChatTab(
  userId: number,
  row: ArchivableChatRow,
): Promise<boolean> {
  if (row.archivedAt !== null) return false;
  await (row.taskChatExternalId === null
    ? setChatLifecycle(userId, row.externalId, 'archived')
    : closeChatTab(userId, row.externalId));
  return true;
}

export async function archiveChatTabIn(
  tx: Prisma.TransactionClient,
  userId: number,
  row: ArchivableChatRow,
): Promise<boolean> {
  if (row.archivedAt !== null) return false;
  await (row.taskChatExternalId === null
    ? setChatLifecycleIn(tx, userId, row.externalId, 'archived')
    : closeChatTabIn(tx, userId, row.externalId));
  return true;
}

const QUEUE_CANCEL_PASSES = 3;

export class ChatQueueKeptMovingError extends Error {
  constructor(chatId: string) {
    super(`The queue of chat ${chatId} kept changing while it was cancelled.`);
    this.name = 'ChatQueueKeptMovingError';
  }
}

async function cancelQueuedTurns(
  chat: OwnedChat,
  commandId: (turnId: string) => string,
): Promise<number> {
  let cancelled = 0;
  for (let pass = 0; pass < QUEUE_CANCEL_PASSES; pass += 1) {
    const { snapshot } = await loadOwnedConversationSnapshot(chat, {
      limit: 1,
      activity: false,
    });
    const queued = snapshot.turns.filter((turn) => turn.status === 'QUEUED');
    if (queued.length === 0) return cancelled;
    let stateVersion = snapshot.stateVersion;
    let moved = false;
    for (const turn of queued) {
      try {
        const receipt = await commandOwnedConversationTurn(
          chat,
          turn.turnId,
          'cancel',
          {
            commandId: commandId(turn.turnId),
            expectedStateVersion: stateVersion,
          },
        );
        stateVersion = receipt.stateVersion;
        cancelled += 1;
      } catch (error) {
        const code =
          error instanceof CoreApiError
            ? maybeParseConversationCoreError(error.body)?.code
            : undefined;
        if (code === 'TURN_NOT_QUEUED') continue;
        if (code !== 'CONVERSATION_VERSION_CONFLICT') throw error;
        moved = true;
        break;
      }
    }
    if (!moved) return cancelled;
  }
  throw new ChatQueueKeptMovingError(chat.chatId);
}

async function interruptActiveTurn(
  chat: OwnedChat,
  followSuperseded: boolean,
): Promise<boolean> {
  const session = await getCoreFacade().getAgentSession(
    chat.accountId,
    chat.coreAgentSessionId,
  );
  let turnId = session.activeTurnId;
  for (let attempt = 0; turnId !== undefined && attempt < 2; attempt += 1) {
    const result = await interruptChatTurn(chat, turnId, 'agent');
    if (result.outcome === 'interrupt_requested') return true;
    if (result.outcome === 'already_terminal' || !followSuperseded)
      return false;
    turnId = result.activeTurnId;
  }
  return false;
}

export async function stopChatTurnsForAgent(
  chat: OwnedChat,
  options: {
    readonly cancelQueued: boolean;
    readonly commandId: (turnId: string) => string;
  },
): Promise<{ interrupted: boolean; cancelledQueued: number }> {
  const cancelledQueued =
    options.cancelQueued && chat.protocolVersion === 2
      ? await cancelQueuedTurns(chat, options.commandId)
      : 0;
  return {
    interrupted: await interruptActiveTurn(chat, options.cancelQueued),
    cancelledQueued,
  };
}
