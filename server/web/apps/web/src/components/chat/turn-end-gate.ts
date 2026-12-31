const REMEMBERED_TURNS = 32;

export function createTurnEndGate(): {
  rest(chatId: string, turnId: string | undefined): boolean;
  webCore(chatId: string, turnId: string, restHoldsTurn: boolean): boolean;
} {
  const byRest = new Map<string, string[]>();
  const byWebCore = new Map<string, string[]>();
  const has = (
    seen: Map<string, string[]>,
    chatId: string,
    turnId: string,
  ): boolean => seen.get(chatId)?.includes(turnId) === true;
  const remember = (
    seen: Map<string, string[]>,
    chatId: string,
    turnId: string,
  ): void => {
    const turns = [...(seen.get(chatId) ?? []), turnId];
    seen.set(chatId, turns.slice(-REMEMBERED_TURNS));
  };
  return {
    rest(chatId, turnId) {
      if (turnId === undefined) return true;
      if (has(byWebCore, chatId, turnId)) return false;
      remember(byRest, chatId, turnId);
      return true;
    },
    webCore(chatId, turnId, restHoldsTurn) {
      if (
        restHoldsTurn ||
        has(byRest, chatId, turnId) ||
        has(byWebCore, chatId, turnId)
      )
        return false;
      remember(byWebCore, chatId, turnId);
      return true;
    },
  };
}

export interface TurnEndReactions {
  readonly seedTitle: (chatId: string) => void;
  readonly terminal: (chatId: string) => void;
  readonly refreshFiles: (chatId: string) => void;
}

export function createTurnEnd(): {
  rest(
    chatId: string,
    turnId: string | undefined,
    reactions: TurnEndReactions,
  ): void;
  webCore(
    chatId: string,
    turnId: string,
    restHoldsTurn: boolean,
    reactions: TurnEndReactions,
  ): void;
} {
  const gate = createTurnEndGate();
  const run = (chatId: string, reactions: TurnEndReactions): void => {
    reactions.refreshFiles(chatId);
    reactions.seedTitle(chatId);
    reactions.terminal(chatId);
  };
  return {
    rest(chatId, turnId, reactions) {
      if (gate.rest(chatId, turnId)) run(chatId, reactions);
    },
    webCore(chatId, turnId, restHoldsTurn, reactions) {
      if (gate.webCore(chatId, turnId, restHoldsTurn)) run(chatId, reactions);
    },
  };
}
