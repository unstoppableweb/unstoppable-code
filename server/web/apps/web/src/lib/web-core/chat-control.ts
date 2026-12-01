// ---------------------------------------------------------------------------
// Chat control shared by the web core's chat operations and the cloud agent
// actions (CAN-6306): archiving a chat as `chat.archive_tab` does, and
// stopping a chat's turns at another chat's agent's request.
//
// `core.chat.turn.cancel` serves only the user's Stop. An agent-originated
// stop comes from a trusted server caller, never the wire, and Core records
// it with the `agent` interrupt reason.
// ---------------------------------------------------------------------------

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

/** The lifecycle fields of a chat row that archiving it reads. */
export interface ArchivableChatRow {
  readonly externalId: string;
  readonly taskChatExternalId: string | null;
  readonly archivedAt: Date | null;
}

/**
 * `chat.archive_tab`: a tab closes on its own, and a task's root archives
 * the task with its tabs. False when the chat was already archived. The
 * lifecycle services' refusals (a pending first message, a worktree's live
 * task) propagate to the caller.
 */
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

/** {@link archiveChatTab} in the caller's transaction. */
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

/** Re-reads of the queue a cancel makes when the conversation moves on. */
const QUEUE_CANCEL_PASSES = 3;

/**
 * The chat's conversation kept moving while its queue was cancelled, so
 * queued turns may remain. Some may already be cancelled: the caller treats
 * it as an unknown outcome a retry of the same write finishes.
 */
export class ChatQueueKeptMovingError extends Error {
  constructor(chatId: string) {
    super(`The queue of chat ${chatId} kept changing while it was cancelled.`);
    this.name = 'ChatQueueKeptMovingError';
  }
}

/**
 * Cancels the turns queued in a conversation v2 chat, as
 * `core.chat.queue.entry.cancel` cancels one, and counts them. A turn that
 * started meanwhile is left to the interrupt; a conversation that moved is
 * read again, and one that keeps moving fails the cancel before anything is
 * interrupted. `commandId` keys each turn's cancel, so a retry of the same
 * write replays Core's receipt instead of failing.
 */
async function cancelQueuedTurns(
  chat: OwnedChat,
  commandId: (turnId: string) => string,
): Promise<number> {
  let cancelled = 0;
  for (let pass = 0; pass < QUEUE_CANCEL_PASSES; pass += 1) {
    // The read holds every unfinished turn, whatever its limit.
    const { snapshot } = await loadOwnedConversationSnapshot(chat, {
      limit: 1,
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

/**
 * Interrupts the chat's running turn with the `agent` reason. A turn that
 * Core says another has superseded is followed only with `followSuperseded`:
 * an interrupt leaves queued input to run, while a cancel stops whatever
 * runs once the queue is gone.
 */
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

/**
 * Stops a chat's work for another chat's agent: with `cancelQueued`, first
 * the turns queued in it (conversation v2; a v1 chat queues none), then its
 * running turn. `interrupted` is false when no turn was running.
 */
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
