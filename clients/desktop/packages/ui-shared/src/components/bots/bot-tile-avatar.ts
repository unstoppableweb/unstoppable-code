import type { BotImageGlyph } from '@canopy/protocol/bot-glyph';
import {
  deriveBotTileAvatarColors,
  type BotColorTheme,
} from '../../lib/bot-colors';
import { rasterizeAvatarSvg } from './bot-avatar-svg';

/*
 * The tile avatar (CAN-10440): a two-by-two mosaic of quarter circles, dots
 * and blocks in one theme color on a tinted rounded square, drawn from a
 * seed. No face and no character. It is drawn here, with no model and no
 * network, so the same seed always gives the same shapes and color key.
 * Ported from `tiles()` in the bot-first onboarding storyboard.
 */

const COLOR_KEYS = [
  'categorical-1',
  'categorical-2',
  'categorical-3',
  'categorical-4',
  'categorical-5',
  'categorical-6',
] as const;

/** FNV-1a over the seed, then a mulberry32-style stream in [0, 1). */
function seededRandom(seed: string): () => number {
  let hash = 2166136261;
  for (const character of seed) {
    hash ^= character.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return () => {
    hash += 0x6d2b79f5;
    let t = hash;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(random: () => number, count: number): number {
  return Math.floor(random() * count);
}

/** A quarter circle filling a 20-unit cell, its corner at one of four. */
function quarter(x: number, y: number, corner: number, fill: string): string {
  const right = (corner & 1) !== 0;
  const bottom = (corner & 2) !== 0;
  const cx = x + (right ? 20 : 0);
  const cy = y + (bottom ? 20 : 0);
  const sweep = corner === 0 || corner === 3 ? 1 : 0;
  return `<path d="M${cx} ${cy} L${cx + (right ? -20 : 20)} ${cy} A20 20 0 0 ${sweep} ${cx} ${cy + (bottom ? -20 : 20)} Z" fill="${fill}"/>`;
}

/**
 * The tile avatar for `seed` as SVG markup, 256 px square on a 64-unit
 * grid, in `theme`'s resolved colors. The seed only chooses shapes and a
 * color key; it is never written into the markup.
 */
export function botTileAvatarSvg(seed: string, theme: BotColorTheme): string {
  const random = seededRandom(`t${seed}`);
  const key = COLOR_KEYS[pick(random, COLOR_KEYS.length)] ?? 'categorical-1';
  const { ink, tint } = deriveBotTileAvatarColors(key, theme);
  let cells = '';
  for (let index = 0; index < 4; index += 1) {
    const x = 12 + (index % 2) * 20;
    const y = 12 + Math.floor(index / 2) * 20;
    const shape = pick(random, 6);
    if (shape < 4) cells += quarter(x, y, shape, ink);
    else if (shape === 4)
      cells += `<circle cx="${x + 10}" cy="${y + 10}" r="7" fill="${ink}"/>`;
    else
      cells += `<rect x="${x + 1}" y="${y + 1}" width="18" height="18" rx="3" fill="${ink}" fill-opacity=".45"/>`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 64 64"><rect width="64" height="64" rx="19" fill="${tint}"/>${cells}</svg>`;
}

/**
 * The tile avatar for `seed` as an ordinary image glyph, encoded by the
 * same ladder as Upload and Generate so it passes `isValidBotImageGlyph`.
 * Null when the browser cannot draw or encode it. Browser-only.
 */
export async function drawBotTileAvatar(
  seed: string,
  theme: BotColorTheme,
): Promise<BotImageGlyph | null> {
  return await rasterizeAvatarSvg(botTileAvatarSvg(seed, theme));
}
