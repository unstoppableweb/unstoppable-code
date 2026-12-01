import { createContext, useContext } from 'react';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';

/**
 * The glyph a custom Bot's Primary transcript shows beside each reply
 * (07-primary-chat.md › Chat-style transcript). `null` everywhere else, so
 * every other chat keeps the agent transcript.
 */
export const BotReplyGlyphContext = createContext<BotRecord['glyph'] | null>(
  null,
);

export function useBotReplyGlyph(): BotRecord['glyph'] | null {
  return useContext(BotReplyGlyphContext);
}
