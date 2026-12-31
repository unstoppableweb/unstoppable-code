// ---------------------------------------------------------------------------
// Whether a running Slack follow-up turn has decided to reply (CAN-9846).
//
// The web shows its pending mark (👀) on a follow-up only once the turn can
// no longer end with only the no-reply marker: when the turn called a tool,
// or wrote assistant text that isn't the marker or the start of it. The
// Slack turn status reports it as `replying`, which the web reads while it
// polls the turn. A mention, a DM and an ambient turn never carry it: the
// web gives the first two its working status at handoff, and an ambient
// turn never gets a mark.
//
// Read from the first transcript page while the turn runs; a page that no
// longer holds the prompt reads as undecided, so nothing is reported. Once a
// turn decided, or proved not to be a follow-up, the answer is kept, so its
// later polls read nothing. Nothing here logs.
// ---------------------------------------------------------------------------

import {
  SLACK_FOLLOW_UP_NOTE_PREFIX,
  SLACK_NO_REPLY_MARKER,
} from '@canopy/protocol/remote-control/channels';
import { isRootUserTurnBoundary } from '@canopy/agent-transcript/lib/turn-boundary';
import type { PersistedChatMessage } from '@canopy/agent-transcript/types';
import type { TranscriptPage } from '@canopy/agent-transcript/transcript-storage';

/** The turns whose answer is kept; the oldest is dropped past this. */
const MAX_DECIDED_TURNS = 500;

/** A decided turn: it replies, or it isn't a follow-up. */
type Decided = 'replying' | 'not_follow_up';

const decidedTurns = new Map<string, Decided>();

function turnKey(chatId: string, userMessageId: string): string {
  return `${chatId}\u0000${userMessageId}`;
}

function remember(key: string, decided: Decided): void {
  decidedTurns.delete(key);
  decidedTurns.set(key, decided);
  if (decidedTurns.size > MAX_DECIDED_TURNS) {
    const oldest = decidedTurns.keys().next();
    if (oldest.done !== true) decidedTurns.delete(oldest.value);
  }
}

function messageText(message: PersistedChatMessage): string {
  return message.blocks
    .map((block) => (block.type === 'text' ? block.text : ''))
    .join('');
}

/**
 * Whether the turn's assistant text so far may still become exactly the
 * no-reply marker, which the web also reads inside backticks.
 */
function mayStillBeMarker(text: string): boolean {
  let rest = text.trim();
  if (rest.startsWith('`')) rest = rest.slice(1).trimStart();
  if (rest.endsWith('`')) rest = rest.slice(0, -1).trimEnd();
  return SLACK_NO_REPLY_MARKER.startsWith(rest);
}

/**
 * Whether the rows after a follow-up's prompt show the turn decided to
 * reply: a tool call, or assistant text that can't become the marker.
 */
function followUpTurnReplying(turn: readonly PersistedChatMessage[]): boolean {
  let text = '';
  for (const message of turn) {
    if (message.role !== 'assistant') continue;
    if (message.blocks.some((block) => block.type === 'tool_use')) return true;
    text += messageText(message);
  }
  return !mayStillBeMarker(text);
}

/**
 * The `replying` field of a running Slack turn's status: present once a
 * follow-up's turn decided to reply. `readPage` reads the tab's newest
 * transcript page.
 */
export async function slackTurnReplying(
  readPage: () => Promise<TranscriptPage>,
  chatId: string,
  userMessageId: string,
): Promise<{ readonly replying?: true }> {
  const key = turnKey(chatId, userMessageId);
  const known = decidedTurns.get(key);
  if (known !== undefined)
    return known === 'replying' ? { replying: true } : {};
  const { messages } = await readPage();
  const index = messages.findIndex((message) => message.id === userMessageId);
  const prompt = messages[index];
  if (prompt === undefined) return {};
  if (
    !messageText(prompt).trimStart().startsWith(SLACK_FOLLOW_UP_NOTE_PREFIX)
  ) {
    remember(key, 'not_follow_up');
    return {};
  }
  const after = messages.slice(index + 1);
  const next = after.findIndex(isRootUserTurnBoundary);
  const turn = next === -1 ? after : after.slice(0, next);
  if (!followUpTurnReplying(turn)) return {};
  remember(key, 'replying');
  return { replying: true };
}
