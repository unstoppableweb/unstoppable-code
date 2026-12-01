/**
 * Chat ⇄ panel binding for Remote Control, mirroring the desktop's
 * `lib/panels/chat-panel-binding.ts`.
 *
 * One chat maps to exactly one panel (`kind: 'chat'`, instance
 * `{ chatTabId }`), so the panel tab strip IS the chat tab strip — the same
 * model the desktop uses. Before this, the portal seeded a single generic
 * `panel-chat` titled "Chat" and rendered its own `ChatTabBar` inside it,
 * which produced two stacked tab rows and two `+` buttons where the desktop
 * has one of each.
 *
 * Panel ids are DERIVED from the chat id so bound panels are deterministically
 * addressable: the sync bridge, the default layout, and UI automation all mint
 * the same id for the same chat without discovering generated ids.
 */

/** The group that holds every chat panel. */
export const REMOTE_CONTROL_CHAT_GROUP_ID = 'group-chat';

/** The deterministic panel id for a chat. */
export function remoteControlChatPanelId(chatId: string): string {
  return `panel-chat-${chatId}`;
}

/**
 * The chat id a bound panel renders, or `undefined` when the panel carries no
 * binding (a legacy `panel-chat` restored from a v1 layout, say).
 */
export function remoteControlChatIdFromInstance(
  instance: Readonly<Record<string, string>> | undefined,
): string | undefined {
  const chatTabId = instance?.chatTabId;
  // `'current'` was the v1 sentinel for "whichever chat is active"; it names no
  // particular chat, so it is not a binding.
  if (!chatTabId || chatTabId === 'current') return undefined;
  return chatTabId;
}
