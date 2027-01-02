import type { PersistedChatMessage } from '../types';

export const BOT_SILENCE_TOKEN = '[SILENCE]';

export const BOT_SILENT_TURN_STAMP = 'canopy_bot_silent_turn';

export type BotSilentTurnInput = 'person' | 'background';

export interface BotSilentTurnStamp {
  messageId: string;
  input: BotSilentTurnInput;
}

export function isBotSilenceText(text: string): boolean {
  return text.trim() === BOT_SILENCE_TOKEN;
}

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

export const BOT_QUIET_TURN_STAMP = 'canopy_bot_quiet_turn';

export interface BotQuietTurnStamp {
  reason: 'check_in_no_report';
}

export function readBotQuietTurnStamp(data: unknown): BotQuietTurnStamp | null {
  if (typeof data !== 'object' || data === null) return null;
  const stamp: unknown = Reflect.get(data, BOT_QUIET_TURN_STAMP);
  if (typeof stamp !== 'object' || stamp === null) return null;
  const reason: unknown = Reflect.get(stamp, 'reason');
  return reason === 'check_in_no_report' ? { reason } : null;
}
