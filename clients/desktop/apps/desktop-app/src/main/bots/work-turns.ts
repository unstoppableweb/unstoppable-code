/**
 * Whether the current Bot turn in a chat reported anything: a TrackWork
 * change applied or a Suggest granted. The quiet rule reads it at the turn's
 * end, so a check-in turn that reported nothing neither marks the chat
 * unread nor notifies. In memory only, bounded, one entry per chat.
 */

export interface BotWorkTurnChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

interface BotWorkTurn {
  readonly userMessageId: string;
  reported: boolean;
}

const MAX_TRACKED_CHATS = 500;
const turns = new Map<string, BotWorkTurn>();

function keyOf(chat: BotWorkTurnChat): string {
  return JSON.stringify([chat.projectId, chat.worktreeId, chat.chatId]);
}

/** Starts the record for a turn; a chat holds one turn at a time. */
export function beginBotWorkTurn(
  chat: BotWorkTurnChat,
  userMessageId: string,
): void {
  const key = keyOf(chat);
  turns.delete(key);
  turns.set(key, { userMessageId, reported: false });
  while (turns.size > MAX_TRACKED_CHATS) {
    const oldest = turns.keys().next().value;
    if (oldest === undefined) break;
    turns.delete(oldest);
  }
}

/** The user message that opened the chat's current turn, or null. */
export function currentBotWorkTurnMessageId(
  chat: BotWorkTurnChat,
): string | null {
  return turns.get(keyOf(chat))?.userMessageId ?? null;
}

/** The current turn applied a TrackWork change or got a suggestion. */
export function markBotWorkTurnReported(chat: BotWorkTurnChat): void {
  const turn = turns.get(keyOf(chat));
  if (turn !== undefined) turn.reported = true;
}

/**
 * Whether the turn opened by `userMessageId` reported anything, and clears
 * it. A turn with no record (another turn started since, or the app
 * restarted) answers `null`: unknown, so nothing is made quiet.
 */
export function takeBotWorkTurnReported(
  chat: BotWorkTurnChat,
  userMessageId: string,
): boolean | null {
  const key = keyOf(chat);
  const turn = turns.get(key);
  if (turn === undefined || turn.userMessageId !== userMessageId) return null;
  turns.delete(key);
  return turn.reported;
}
