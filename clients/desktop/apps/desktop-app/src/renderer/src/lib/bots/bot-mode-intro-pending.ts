import { useSyncExternalStore } from 'react';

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

export function botModeIntroOwedChat(botId: string): string | null {
  return owed.get(botId) ?? null;
}

export function setBotModeIntroOwed(
  botId: string,
  chatId: string | null,
): void {
  if ((owed.get(botId) ?? null) === chatId) return;
  if (chatId === null) owed.delete(botId);
  else owed.set(botId, chatId);
  changed();
}

export function useBotModeIntroOwedChat(botId: string): string | null {
  return useSyncExternalStore(subscribe, () => owed.get(botId) ?? null);
}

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

export function useBotModeIntroPending(botId: string): boolean {
  return useSyncExternalStore(subscribe, () => onScreen.has(botId));
}
