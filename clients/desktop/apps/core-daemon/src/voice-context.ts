import {
  DEFAULT_VOICE_CONVERSATION_LIMITS,
  type VoiceContextMessage,
} from '@canopy/core-runtime/voice';
import { visibleMessageRawText } from '@canopy/core-runtime/voice';
import type { PersistedChatMessage } from './voice-chat-reads';
export function voiceContextMessages(
  messages: readonly PersistedChatMessage[],
  limit: number = DEFAULT_VOICE_CONVERSATION_LIMITS.contextMessages,
): VoiceContextMessage[] {
  const context: VoiceContextMessage[] = [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (context.length >= limit) break;
    const message = messages[index];
    if (message === undefined) continue;
    if (message.role === 'system') {
      const turns = message.blocks.filter(
        (block) => block.type === 'voice_turn',
      );
      for (const block of turns.reverse()) {
        if (context.length >= limit) break;
        context.push({
          role: block.speaker === 'user' ? 'voice-user' : 'voice-agent',
          text: block.text,
        });
      }
      continue;
    }
    const text = visibleMessageRawText(message).trim();
    if (text.length > 0) context.push({ role: message.role, text });
  }
  return context.reverse();
}

function normalized(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

const PARTIAL_MATCH_MIN_CHARS = 12;

export function sentMessageIdIn(
  messages: readonly PersistedChatMessage[],
  text: string,
  sentAfter: number,
): string | null {
  const wanted = normalized(text);
  if (wanted.length === 0) return null;
  const partial = wanted.length >= PARTIAL_MATCH_MIN_CHARS;
  let partialMatch: string | null = null;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== 'user' || message.timestamp < sentAfter) continue;
    const sent = normalized(visibleMessageRawText(message));
    if (sent === wanted) return message.id;
    if (
      partial &&
      partialMatch === null &&
      (sent.endsWith(wanted) || sent.startsWith(wanted))
    )
      partialMatch = message.id;
  }
  return partialMatch;
}
