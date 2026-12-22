import {
  LIVE_SHARE_ROOM_ATTACH_MAX_BYTES,
  LIVE_SHARE_ROOM_ATTACH_MAX_MESSAGES,
} from '@canopy/protocol/untrusted-quote';

/*
 * Live share room mode (CAN-10563): the rules both composers follow, kept
 * pure so the owner's desktop composer and a viewer's composer can't drift.
 *
 * Everyone in a chat sees every message, so the only question is whether
 * the agent acts. While someone else is in the chat, the owner's messages go
 * to everyone and the agent acts only on `@agent`. "Here" means in this chat
 * right now. Copy talks about presence, never watching.
 */

export type LiveShareComposerMode = 'agent' | 'room';

/** Where an owner's message goes: the room, or the agent. */
export type LiveShareRecipient = 'everyone' | 'agent';

/** The token that asks the agent; there is one agent, so it's unambiguous. */
export const LIVE_SHARE_AGENT_TOKEN = '@agent';

const AGENT_MENTION = /(^|\s)@agent(?=$|[\s.,;:!?)])/i;

/** Whether the text asks the agent with `@agent`. */
export function mentionsLiveShareAgent(text: string): boolean {
  return AGENT_MENTION.test(text);
}

/**
 * The `@` query the caret is in, for the mention menu: the word after an
 * `@` that starts the text or follows a space, up to the caret. Null when
 * the caret isn't in one.
 */
export function liveShareMentionQuery(textBeforeCaret: string): string | null {
  const match = /(?:^|\s)@([\p{L}\p{N}._-]{0,40})$/u.exec(textBeforeCaret);
  return match ? (match[1] ?? '') : null;
}

/** The word a person is mentioned by: their first name, else the name. */
export function liveShareMentionName(displayName: string): string {
  const name = displayName.trim();
  const first = name.includes('@') ? name.split('@')[0] : name.split(/\s+/)[0];
  return (first ?? name).replace(/[^\p{L}\p{N}._-]/gu, '') || name;
}

/** Whether the text mentions this person (`@Priya`). */
export function mentionsLiveSharePerson(
  text: string,
  displayName: string,
): boolean {
  const name = liveShareMentionName(displayName);
  if (name === '') return false;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|\\s)@${escaped}(?=$|[\\s.,;:!?)])`, 'iu').test(text);
}

/**
 * The composer's mode, latched under a draft (CAN-10563): it follows who is
 * here only while the composer is empty, so a person arriving or leaving
 * never changes where a draft goes. `joined` names who arrived while a
 * draft stayed in agent mode, for the strip's notice.
 */
export interface LiveShareModeState {
  readonly mode: LiveShareComposerMode;
  /** People here when the mode was last settled. */
  readonly here: readonly string[];
  /** Who arrived under an agent-mode draft, by name. */
  readonly joined: readonly string[];
}

export const LIVE_SHARE_AGENT_MODE: LiveShareModeState = {
  mode: 'agent',
  here: [],
  joined: [],
};

/**
 * The next mode state. `here` is who is in this chat now, by id, with
 * their names; `draftEmpty` whether the composer has nothing typed.
 */
export function nextLiveShareMode(
  previous: LiveShareModeState,
  here: readonly { readonly id: string; readonly name: string }[],
  draftEmpty: boolean,
): LiveShareModeState {
  const ids = here.map((person) => person.id);
  if (draftEmpty)
    return {
      mode: ids.length > 0 ? 'room' : 'agent',
      here: ids,
      joined: [],
    };
  if (previous.mode === 'room') return { ...previous, here: ids };
  const before = new Set(previous.here);
  const arrived = here
    .filter((person) => !before.has(person.id))
    .map((person) => person.name);
  const stillHere = new Set(ids);
  const joined = [
    ...previous.joined.filter((name) =>
      here.some((person) => person.name === name && stillHere.has(person.id)),
    ),
    ...arrived.filter((name) => !previous.joined.includes(name)),
  ];
  return { mode: 'agent', here: ids, joined };
}

/** Names as a list: "Sergii", "Sergii and Priya", "Sergii, Priya and Dana". */
function listNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/**
 * The strip's notice when people arrive under an agent-mode draft: "Sergii
 * joined. This message still goes to the agent."
 */
export function liveShareDraftNotice(joined: readonly string[]): string | null {
  if (joined.length === 0) return null;
  return `${listNames(joined)} joined. This message still goes to the agent.`;
}

/**
 * The chat's line for arrivals and departures that happen together:
 * "Sergii joined", "Sergii and Priya joined", "Dana joined · Sergii left".
 */
export function liveSharePresenceLine(
  joined: readonly string[],
  left: readonly string[],
): string | null {
  const parts = [
    ...(joined.length > 0 ? [`${listNames(joined)} joined`] : []),
    ...(left.length > 0 ? [`${listNames(left)} left`] : []),
  ];
  return parts.length === 0 ? null : parts.join(' · ');
}

/** A room message as the attach rules read it. */
export interface LiveShareRoomMessageRef {
  readonly commentId: string;
  /** Unix ms. */
  readonly createdAt: number;
  readonly body: string;
}

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * The room messages an `@agent` send attaches (CAN-10563): those written
 * after the agent's last reply, the most recent first to keep, at most 20
 * and 32 KiB of text, returned oldest first. The composer shows each as a
 * removable chip; Send carries only those still attached.
 */
export function liveShareRoomMessagesToAttach<
  T extends LiveShareRoomMessageRef,
>(
  messages: readonly T[],
  /** Unix ms of the agent's last reply; null when it hasn't replied. */
  lastAgentReplyAt: number | null,
): T[] {
  const since = messages
    .filter(
      (message) =>
        lastAgentReplyAt === null || message.createdAt > lastAgentReplyAt,
    )
    .sort((a, b) => a.createdAt - b.createdAt);
  const kept: T[] = [];
  let bytes = 0;
  for (const message of since.reverse()) {
    if (kept.length >= LIVE_SHARE_ROOM_ATTACH_MAX_MESSAGES) break;
    bytes += utf8Length(message.body);
    if (bytes > LIVE_SHARE_ROOM_ATTACH_MAX_BYTES) break;
    kept.push(message);
  }
  return kept.reverse();
}

/** "1 room message attached", "3 room messages attached". */
export function liveShareRoomAttachedLabel(count: number): string {
  return `${count} room ${count === 1 ? 'message' : 'messages'} attached`;
}

/** "1 room message", "4 room messages": the composer's attached chip. */
export function liveShareRoomMessagesLabel(count: number): string {
  return `${count} room ${count === 1 ? 'message' : 'messages'}`;
}
