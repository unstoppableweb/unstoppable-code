/** How many recent turns each path remembers per chat. */
const REMEMBERED_TURNS = 32;

/**
 * Runs a cloud chat's turn-end reactions once per Core turn while both the
 * REST stream and the chat's web core thread report turn ends (CAN-6509).
 * REST is skipped only for a turn the thread already ran, so while no thread
 * reports (the flag off) every REST settle runs, as before.
 */
export function createTurnEndGate(): {
  /** REST's settle of `turnId` (when known): whether to run its reactions. */
  rest(chatId: string, turnId: string | undefined): boolean;
  /**
   * The thread's report of `turnId`: whether to run its reactions. A turn the
   * REST stream still holds open is left to REST's settle, which runs after
   * the client has let the turn go.
   */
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
