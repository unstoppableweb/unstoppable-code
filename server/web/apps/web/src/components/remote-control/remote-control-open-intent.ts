import type { RemoteControlSelectionStorage } from './remote-control-selection-persistence';

export type RemoteControlOpenIntent =
  | 'new-task'
  | 'app-advisor'
  | 'open-selection'
  | 'bots-list'
  | BotOpenIntent;

export type BotOpenIntent = `bot:${string}`;

const BOT_INTENT_PREFIX = 'bot:';

export function botOpenIntent(botId: string): BotOpenIntent {
  return `${BOT_INTENT_PREFIX}${botId}`;
}

export function botIdOfOpenIntent(
  intent: RemoteControlOpenIntent | null,
): string | null {
  return intent !== null &&
    intent.startsWith(BOT_INTENT_PREFIX) &&
    intent.length > BOT_INTENT_PREFIX.length
    ? intent.slice(BOT_INTENT_PREFIX.length)
    : null;
}

export function landsOnChosenTarget(
  intent: RemoteControlOpenIntent | null,
): boolean {
  return (
    intent === 'open-selection' ||
    intent === 'bots-list' ||
    botIdOfOpenIntent(intent) !== null
  );
}

const KEY_PREFIX = 'canopy:portal:open-intent:v1:';

function browserStorage(): RemoteControlSelectionStorage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function key(sessionId: string): string {
  return `${KEY_PREFIX}${sessionId}`;
}

function isIntent(value: unknown): value is RemoteControlOpenIntent {
  return (
    value === 'new-task' ||
    value === 'app-advisor' ||
    value === 'open-selection' ||
    value === 'bots-list' ||
    (typeof value === 'string' &&
      value.startsWith(BOT_INTENT_PREFIX) &&
      value.length > BOT_INTENT_PREFIX.length)
  );
}

export function writeRemoteControlOpenIntent(
  sessionId: string,
  intent: RemoteControlOpenIntent,
  storage: RemoteControlSelectionStorage | null = browserStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(key(sessionId), intent);
  } catch {}
}

export function peekRemoteControlOpenIntent(
  sessionId: string,
  storage: RemoteControlSelectionStorage | null = browserStorage(),
): RemoteControlOpenIntent | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(key(sessionId));
    return isIntent(raw) ? raw : null;
  } catch {
    return null;
  }
}

export function consumeRemoteControlOpenIntent(
  sessionId: string,
  storage: RemoteControlSelectionStorage | null = browserStorage(),
): RemoteControlOpenIntent | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(key(sessionId));
    storage.removeItem(key(sessionId));
    return isIntent(raw) ? raw : null;
  } catch {
    return null;
  }
}
