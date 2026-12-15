import { useSyncExternalStore } from 'react';

/**
 * Bot modes release (CAN-10161): two facts about a Bot's intro card in this
 * window, both kept only by `DesktopBotModeIntroHost`.
 *
 * - Owed: the card was shown and the person hasn't acted on it, and its offer
 *   still holds. A remount (the container viewer, a layout change, another
 *   Bot and back) shows it again; a new launch doesn't. It ends on Switch,
 *   Not now or Settings, and as soon as a host reads that the offer is gone.
 * - On screen: a host renders the card now, or is about to render an owed
 *   one again. Each host holds it while that is so and releases it when it
 *   stops, unmount included. The streak card (CAN-10160 R7) waits only while
 *   it is held, so a card that stopped showing never holds it back.
 */
const owed = new Set<string>();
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

export function isBotModeIntroOwed(botId: string): boolean {
  return owed.has(botId);
}

export function setBotModeIntroOwed(botId: string, value: boolean): void {
  if (owed.has(botId) === value) return;
  if (value) owed.add(botId);
  else owed.delete(botId);
  changed();
}

/** Whether the Bot's card is owed in this window, as it changes. */
export function useBotModeIntroOwed(botId: string): boolean {
  return useSyncExternalStore(subscribe, () => owed.has(botId));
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
