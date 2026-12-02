import { isBotId } from '@canopy/protocol/chat-targets';
import type { TaskCreator } from '../types';

/**
 * A stored task creator (BOTS-21), or undefined when the stored value is
 * absent or malformed. Readers project only this shape, so a hand-edited row
 * never reaches agents or the sidebar as a creator.
 */
export function readTaskCreator(value: unknown): TaskCreator | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const kind: unknown = Reflect.get(value, 'kind');
  const botId: unknown = Reflect.get(value, 'botId');
  return kind === 'bot' && typeof botId === 'string' && isBotId(botId)
    ? { kind: 'bot', botId }
    : undefined;
}
