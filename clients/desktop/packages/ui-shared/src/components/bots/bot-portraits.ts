import { BOT_PORTRAIT_NAMES, type BotGlyph } from '@canopy/protocol/bot-glyph';
import portraits from './bitmap-avatars.json';

const available = new Set<string>(BOT_PORTRAIT_NAMES);
export const BITMAP_AVATARS = portraits.filter(({ id }) => available.has(id));

const sources = new Map(
  portraits.map(({ id, data }) => [id, `data:image/png;base64,${data}`]),
);

export function bitmapAvatarSource(glyph: BotGlyph): string | undefined {
  return glyph.kind === 'icon' ? sources.get(glyph.name) : undefined;
}
