import type { RemoteControlSelectionStorage } from './remote-control-selection-persistence';

/**
 * One-shot handoff into the `/chat` shell from another portal route. Routes
 * outside `/chat` render the same sidebar, but its rows have no local surface
 * to open, so they record what the user asked for, navigate to `/chat`, and
 * the shell consumes the intent once after mount. Keyed per shell session like
 * the other portal persistence.
 *
 * `'open-selection'` is the one that means "do NOT open New Task". `/chat`
 * seeds `newTaskOpen` from `defaultToNewTask`, which is on whenever cloud
 * agents are, so every arrival at `/chat` opened the New Task composer — on
 * top of the row the rail had just persisted. Clicking a chat from Account
 * therefore navigated correctly and then covered the chat with a blank
 * composer, which read as "the sidebar just dumps me on the lander".
 *
 * It carries no payload: the selection itself already went through
 * `writePersistedRemoteControlTarget`, and duplicating it here would give two sources
 * of truth for one decision. This says only "a target was chosen deliberately,
 * land on it".
 */
export type RemoteControlOpenIntent =
  | 'new-task'
  | 'app-advisor'
  | 'open-selection'
  /** The Bots list, from a Bots section's All Bots on another route. */
  | 'bots-list'
  /** A custom Bot's page, from its Bots row on another route. */
  | BotOpenIntent;

/** Opens one Bot's page; the id rides in the intent, not in a second key. */
export type BotOpenIntent = `bot:${string}`;

const BOT_INTENT_PREFIX = 'bot:';

export function botOpenIntent(botId: string): BotOpenIntent {
  return `${BOT_INTENT_PREFIX}${botId}`;
}

/** The Bot a `bot:` intent opens, or null for any other intent. */
export function botIdOfOpenIntent(
  intent: RemoteControlOpenIntent | null,
): string | null {
  return intent !== null &&
    intent.startsWith(BOT_INTENT_PREFIX) &&
    intent.length > BOT_INTENT_PREFIX.length
    ? intent.slice(BOT_INTENT_PREFIX.length)
    : null;
}

/** Whether `/chat` lands on something chosen, rather than New Task. */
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
  } catch {
    // Non-fatal: the user simply lands on /chat without the handoff.
  }
}

/** Reads the intent without clearing it, for UI painted before `/chat` mounts. */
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

/** Reads AND clears the intent, so a later plain visit does not replay it. */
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
