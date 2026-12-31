import {
  LIVE_SHARE_ROOM_ATTACH_MAX_BYTES,
  LIVE_SHARE_ROOM_ATTACH_MAX_MESSAGES,
} from '@canopy/protocol/untrusted-quote';

export type LiveShareComposerMode = 'agent' | 'room';

export type LiveShareRecipient = 'everyone' | 'agent';

export const LIVE_SHARE_AGENT_TOKEN = '@agent';

const AGENT_MENTION = /(^|\s)@agent(?=$|[\s.,;:!?)])/i;

export function mentionsLiveShareAgent(text: string): boolean {
  return AGENT_MENTION.test(text);
}

export function liveShareMentionQuery(textBeforeCaret: string): string | null {
  const match = /(?:^|\s)@([\p{L}\p{N}._-]{0,40})$/u.exec(textBeforeCaret);
  return match ? (match[1] ?? '') : null;
}

export function liveShareMentionName(displayName: string): string {
  const name = displayName.trim();
  const first = name.includes('@') ? name.split('@')[0] : name.split(/\s+/)[0];
  return (first ?? name).replace(/[^\p{L}\p{N}._-]/gu, '') || name;
}

export function mentionsLiveSharePerson(
  text: string,
  displayName: string,
): boolean {
  const name = liveShareMentionName(displayName);
  if (name === '') return false;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|\\s)@${escaped}(?=$|[\\s.,;:!?)])`, 'iu').test(text);
}

export interface LiveShareModeState {
  readonly mode: LiveShareComposerMode;
  readonly here: readonly string[];
  readonly joined: readonly string[];
}

export const LIVE_SHARE_AGENT_MODE: LiveShareModeState = {
  mode: 'agent',
  here: [],
  joined: [],
};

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

function listNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

export function liveShareDraftNotice(joined: readonly string[]): string | null {
  if (joined.length === 0) return null;
  return `${listNames(joined)} joined. This message still goes to the agent.`;
}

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

export interface LiveShareRoomMessageRef {
  readonly commentId: string;
  readonly createdAt: number;
  readonly body: string;
}

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

export function liveShareRoomMessagesToAttach<
  T extends LiveShareRoomMessageRef,
>(messages: readonly T[], lastAgentReplyAt: number | null): T[] {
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

export function liveShareRoomAttachedLabel(count: number): string {
  return `${count} room ${count === 1 ? 'message' : 'messages'} attached`;
}

export function liveShareRoomMessagesLabel(count: number): string {
  return `${count} room ${count === 1 ? 'message' : 'messages'}`;
}
