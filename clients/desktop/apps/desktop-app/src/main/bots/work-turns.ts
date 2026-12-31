interface BotWorkTurnChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

interface BotWorkTurn {
  readonly userMessageId: string;
  reported: boolean;
}
const turns = new Map<string, BotWorkTurn>();

function keyOf(chat: BotWorkTurnChat): string {
  return JSON.stringify([chat.projectId, chat.worktreeId, chat.chatId]);
}

export function currentBotWorkTurnMessageId(
  chat: BotWorkTurnChat,
): string | null {
  return turns.get(keyOf(chat))?.userMessageId ?? null;
}

export function markBotWorkTurnReported(chat: BotWorkTurnChat): void {
  const turn = turns.get(keyOf(chat));
  if (turn !== undefined) turn.reported = true;
}
