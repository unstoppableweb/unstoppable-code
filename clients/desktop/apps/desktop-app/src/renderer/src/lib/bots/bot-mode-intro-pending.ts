import { useSyncExternalStore } from 'react';

/**
 * Bot modes release (CAN-10161): two facts about a Bot's intro card in this
 * window, both kept only by `DesktopBotModeIntroHost`.
 *
 * - Owed: the card was shown in one chat and the person hasn't acted on it,
 *   and its offer still holds. It is owed to that chat only (CAN-10414: a
 *   one-off tip in that chat's messages): a remount of that chat (a layout
 *   change, another Bot and back) shows it again, the Bot's other chats
 *   don't, and a new launch doesn't. It ends on ×, Switch, Not now or
 *   Settings, and as soon as a host reads that the offer is gone.
 * - On screen: a host renders the card now, or is about to render an owed
 *   one again. Each host holds it while that is so and releases it when it
 *   stops, unmount included. The streak card (CAN-10160 R7) waits only while
 *   it is held, so a card that stopped showing never holds it back.
 */
/** Bot id → the chat its owed card shows in. */
const owed = new Map<string, string>();
const onScreen = new Map<string, number>();
const listeners = new Set<() => void>();

function changed(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

/** The chat the Bot's owed card shows in, or `null` when none is owed. */
export function botModeIntroOwedChat(botId: string): string | null {
  return owed.get(botId) ?? null;
}

/** Owes the Bot's card to `chatId`, or ends it with `null`. */
export function setBotModeIntroOwed(
  botId: string,
  chatId: string | null,
): void {
  if ((owed.get(botId) ?? null) === chatId) return;
  if (chatId === null) owed.delete(botId);
  else owed.set(botId, chatId);
  changed();
}

/** The chat the Bot's card is owed to in this window, as it changes. */
export function useBotModeIntroOwedChat(botId: string): string | null {
  return useSyncExternalStore(subscribe, () => owed.get(botId) ?? null);
}

/**
 * Holds the Bot's card as on screen until the returned release, which is
 * safe to call more than once. Counted, so two hosts of one Bot don't
 * release each other's hold.
 */
export function holdBotModeIntroOnScreen(botId: string): () => void {
  onScreen.set(botId, (onScreen.get(botId) ?? 0) + 1);
  changed();
  let released = false;
  return (): void => {
    if (released) return;
    released = true;
    const left = (onScreen.get(botId) ?? 1) - 1;
    if (left > 0) onScreen.set(botId, left);
    else onScreen.delete(botId);
    changed();
  };
}

/** Whether the Bot's intro card is on screen in this window, as it changes. */
export function useBotModeIntroPending(botId: string): boolean {
  return useSyncExternalStore(subscribe, () => onScreen.has(botId));
}
