import {
  SLACK_FOLLOW_UP_NOTE_PREFIX,
  SLACK_NO_REPLY_MARKER,
} from '@canopy/protocol/remote-control/channels';
import { isBotSilencePrefix } from '@canopy/agent-transcript/lib/bot-silence';
import { isRootUserTurnBoundary } from '@canopy/agent-transcript/lib/turn-boundary';
import type { PersistedChatMessage } from '@canopy/agent-transcript/types';
import type { TranscriptPage } from '@canopy/agent-transcript/transcript-storage';

const MAX_DECIDED_TURNS = 500;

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

function mayStillBeMarker(text: string): boolean {
  let rest = text.trim();
  if (rest.startsWith('`')) rest = rest.slice(1).trimStart();
  if (rest.endsWith('`')) rest = rest.slice(0, -1).trimEnd();
  return SLACK_NO_REPLY_MARKER.startsWith(rest) || isBotSilencePrefix(rest);
}

function followUpTurnReplying(turn: readonly PersistedChatMessage[]): boolean {
  let text = '';
  for (const message of turn) {
    if (message.role !== 'assistant') continue;
    if (message.blocks.some((block) => block.type === 'tool_use')) return true;
    text += messageText(message);
  }
  return !mayStillBeMarker(text);
}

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
