import type { PersistedChatMessage } from '@canopy/agent-transcript';
import {
  BOT_SILENT_TURN_STAMP,
  findBotSilentTurn,
} from '@canopy/agent-transcript/lib/bot-silence';
import { logMainProcessWarn } from '../lib/main-process-logging';

/**
 * Silent Bot turns (BOTS-05, plan 07 › Silent turns). The turn's owner calls
 * this with each root terminal event of a turn that ran with the Bot rules,
 * after every earlier event of the turn is committed. It reads the turn's
 * canonical messages and, when the final reply is exactly `[SILENCE]`, returns
 * the event stamped so the transcript marks that reply `silent` and the
 * renderer neither marks the chat unread nor notifies. Completion watchers
 * still fire: they observe the turn's end, which this does not change.
 *
 * Any read failure leaves the event as it was, so the reply shows normally.
 */
export interface BotSilentTurnTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
  userMessageId: string;
}

/** The turn's opening user message and the canonical messages after it. */
export interface BotTurnMessages {
  opening: PersistedChatMessage;
  replies: readonly PersistedChatMessage[];
}

export type ReadTurnMessages = (
  target: BotSilentTurnTarget,
) => Promise<BotTurnMessages | null>;

/**
 * `readTurnMessages` is the turn owner's canonical chat read, so this module
 * reaches chat state only through the caller's own boundary.
 */
export async function stampBotSilentTurn<T extends Record<string, unknown>>(
  event: T,
  target: BotSilentTurnTarget,
  readTurnMessages: ReadTurnMessages,
): Promise<T | (T & Record<typeof BOT_SILENT_TURN_STAMP, unknown>)> {
  let turn: BotTurnMessages | null;
  try {
    turn = await readTurnMessages(target);
  } catch {
    try {
      logMainProcessWarn(
        '[bots] A turn could not be read to check for silence.',
      );
    } catch {
      // A logging failure must not block the turn's end.
    }
    return event;
  }
  const stamp = turn ? findBotSilentTurn(turn.replies, turn.opening) : null;
  return stamp ? { ...event, [BOT_SILENT_TURN_STAMP]: stamp } : event;
}
