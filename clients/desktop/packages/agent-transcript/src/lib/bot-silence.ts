import type { PersistedChatMessage } from '../types';

/**
 * Bot silent turns (BOTS-05, plan 07 › Silent turns).
 *
 * A Bot ends a turn that needs no reply with exactly {@link BOT_SILENCE_TOKEN}.
 * The host decides silence from the canonical transcript, so it works the same
 * for every harness: the turn's final top-level assistant message, trimmed, is
 * exactly the token. The host stamps the turn's root terminal event with
 * {@link BOT_SILENT_TURN_STAMP}; the transcript reducers then mark that message
 * `silent: true`, and the renderer keeps the turn from marking the chat unread
 * or notifying.
 */
export const BOT_SILENCE_TOKEN = '[SILENCE]';

/** The root terminal event field that carries a silent turn's stamp. */
export const BOT_SILENT_TURN_STAMP = 'canopy_bot_silent_turn';

/**
 * What started a silent turn: a person's own message (shown with a quiet "no
 * reply" note, D17) or background input such as a watcher update.
 */
export type BotSilentTurnInput = 'person' | 'background';

export interface BotSilentTurnStamp {
  messageId: string;
  input: BotSilentTurnInput;
}

/** True when the whole reply is the silence token. */
export function isBotSilenceText(text: string): boolean {
  return text.trim() === BOT_SILENCE_TOKEN;
}

/**
 * True while streamed text could still become the silence token, so the
 * renderer can hold it back. Empty text is not a prefix: it renders nothing.
 */
export function isBotSilencePrefix(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length > 0 && BOT_SILENCE_TOKEN.startsWith(trimmed);
}

function topLevelText(message: PersistedChatMessage): string {
  return message.blocks
    .map((block) => (block.type === 'text' ? block.text : ''))
    .filter((value) => value.length > 0)
    .join('\n\n')
    .trim();
}

/**
 * A person typed (or spoke) the message. Watcher, hook, agent, resume and
 * hidden host input are background input.
 */
export function isPersonOriginatedMessage(
  message: PersistedChatMessage,
): boolean {
  return (
    message.role === 'user' &&
    message.hidden !== true &&
    message.watcherFired === undefined &&
    message.agentSent === undefined &&
    message.autoResume === undefined &&
    (message.userMessageSource === undefined ||
      message.userMessageSource === 'human')
  );
}

/**
 * The silent-turn stamp for one turn, or null when the turn replied. `replies`
 * are the turn's canonical messages after `opening`, the user message that
 * opened it (oldest first). The final top-level assistant text decides, as the
 * completion watcher reads it; the opening message alone decides who started
 * the turn, since tool results, steers and answers inside it are user rows too.
 */
export function findBotSilentTurn(
  replies: readonly PersistedChatMessage[],
  opening: PersistedChatMessage,
): BotSilentTurnStamp | null {
  let finalAssistant: PersistedChatMessage | undefined;
  let index = replies.length - 1;
  for (; index >= 0; index -= 1) {
    const message = replies[index];
    if (!message) continue;
    if (message.role === 'user') break;
    if (message.role !== 'assistant') continue;
    if (message.parentToolUseId || message.parentBlockId) continue;
    if (topLevelText(message).length === 0) continue;
    finalAssistant = message;
    break;
  }
  if (!finalAssistant || !isBotSilenceText(topLevelText(finalAssistant)))
    return null;
  return {
    messageId: finalAssistant.id,
    input: isPersonOriginatedMessage(opening) ? 'person' : 'background',
  };
}

/**
 * Keep a running Bot turn's silent mark on its latest reply, in the same write
 * that stores the reply. The turn's end can close its timer before the
 * stamped terminal event commits, so waiting for that stamp would show the
 * token for a moment. `openingId` is the user message that opened the turn.
 * The rule is {@link findBotSilentTurn} on the turn so far; a mark it no
 * longer picks (the Bot went on to reply) is cleared. Returns the same array
 * when nothing changes, including when the opening is not in `messages`.
 */
export function reconcileBotSilentReply<T extends PersistedChatMessage>(
  messages: T[],
  openingId: string,
): T[] {
  let openingIndex = messages.length - 1;
  for (; openingIndex >= 0; openingIndex -= 1) {
    const message = messages[openingIndex];
    if (message?.id === openingId && message.role === 'user') break;
  }
  const opening = messages[openingIndex];
  if (!opening) return messages;
  const stamp = findBotSilentTurn(messages.slice(openingIndex + 1), opening);
  let next: T[] | null = null;
  for (let index = openingIndex + 1; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message || message.role !== 'assistant') continue;
    if (message.id === stamp?.messageId) {
      if (message.silent === true && message.silentInput === stamp.input)
        continue;
      next ??= [...messages];
      next[index] = { ...message, silent: true, silentInput: stamp.input };
    } else if (message.silent === true) {
      next ??= [...messages];
      next[index] = { ...message, silent: undefined, silentInput: undefined };
    }
  }
  return next ?? messages;
}

/** The stamp on a provider event, or null when it has none or a bad one. */
export function readBotSilentTurnStamp(
  data: unknown,
): BotSilentTurnStamp | null {
  if (typeof data !== 'object' || data === null) return null;
  const stamp: unknown = Reflect.get(data, BOT_SILENT_TURN_STAMP);
  if (typeof stamp !== 'object' || stamp === null) return null;
  const messageId: unknown = Reflect.get(stamp, 'messageId');
  const input: unknown = Reflect.get(stamp, 'input');
  if (typeof messageId !== 'string' || messageId.length === 0) return null;
  if (input !== 'person' && input !== 'background') return null;
  return { messageId, input };
}

/**
 * Mark the stamped assistant message silent. Returns the same array when the
 * event has no stamp or the message is absent or already marked.
 */
export function applyBotSilentTurnStamp<T extends PersistedChatMessage>(
  messages: T[],
  data: unknown,
): T[] {
  const stamp = readBotSilentTurnStamp(data);
  if (!stamp) return messages;
  const index = messages.findIndex(
    (message) => message.id === stamp.messageId && message.role === 'assistant',
  );
  const target = index === -1 ? undefined : messages[index];
  if (!target || (target.silent === true && target.silentInput === stamp.input))
    return messages;
  const next = [...messages];
  next[index] = { ...target, silent: true, silentInput: stamp.input };
  return next;
}

/**
 * The root terminal event field that carries a quiet check-in turn's stamp.
 * A check-in turn (a message the host posted with `watcherFired.kind`
 * `Check-in`) that neither applied a TrackWork change nor was granted a
 * suggestion gets it: the reply still shows in the transcript, unfolded and
 * not marked silent, but the turn neither marks the chat unread nor
 * notifies. It is separate from {@link BOT_SILENT_TURN_STAMP}, whose reply
 * must be exactly the silence token.
 */
export const BOT_QUIET_TURN_STAMP = 'canopy_bot_quiet_turn';

export interface BotQuietTurnStamp {
  reason: 'check_in_no_report';
}

/** The quiet stamp on a provider event, or null when it has none or a bad one. */
export function readBotQuietTurnStamp(data: unknown): BotQuietTurnStamp | null {
  if (typeof data !== 'object' || data === null) return null;
  const stamp: unknown = Reflect.get(data, BOT_QUIET_TURN_STAMP);
  if (typeof stamp !== 'object' || stamp === null) return null;
  const reason: unknown = Reflect.get(stamp, 'reason');
  return reason === 'check_in_no_report' ? { reason } : null;
}
