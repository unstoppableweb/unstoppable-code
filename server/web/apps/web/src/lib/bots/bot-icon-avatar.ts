/**
 * A Bot's icon drawn as a picture, for the avatar of its Linear comments
 * (CAN-10458). One picture per icon name and colour token, the same for
 * every account, so its URL says nothing about the Bot or its owner.
 *
 * It draws the app's own icon (`BOT_ICON_OPTIONS`, as its bare artwork:
 * Next's server React can't run the app wrapper's hooks under
 * `react-dom/server`) on its tile, in the colours the app derives
 * (`deriveBotColors`) on its light theme, and
 * `sharp` turns that into a 256-pixel PNG. Each pair is drawn once per
 * process; a failed drawing is tried again next time.
 */
import 'server-only';
import { createElement } from 'react';
import sharp from 'sharp';
import type { BotIconAvatar } from '@canopy/protocol/bots/bot-trigger-reply';
import { BOT_ICON_OPTIONS } from '@canopy/ui-shared/components/bots/bot-icons';
import { appIconGlyph } from '@canopy/ui-shared/icons/AppIcons';
import {
  deriveBotColors,
  type BotColorTheme,
} from '@canopy/ui-shared/lib/bot-colors';

const SIDE = 256;
/** The icon's share of the tile, as the app's 20-pixel icon on 32. */
const GLYPH = 160;
/** The tile's corner, as the app's 8 pixels on 32. */
const CORNER = 64;

/**
 * The Unstoppable light theme's tokens the app reads for a Bot's colours
 * (`useBotColorTheme`), resolved from `generated-theme-tokens.css`:
 * `--bg-secondary`, `--bg-base`, `--bg-quaternary`, `--fg-secondary` and
 * `--categorical-1` to `-6`.
 */
const LIGHT_THEME: BotColorTheme = {
  surface: '#ffffff',
  backdrops: ['#f2f2f1', '#ffffff'],
  neutral: '#555554',
  palette: {
    neutral: '#555554',
    'categorical-1': '#1955fa',
    'categorical-2': '#308600',
    'categorical-3': '#b95900',
    'categorical-4': '#c70002',
    'categorical-5': '#7224d7',
    'categorical-6': '#bb0061',
  },
};

async function draw(icon: BotIconAvatar): Promise<Buffer> {
  const option = BOT_ICON_OPTIONS.find(({ name }) => name === icon.name);
  const glyph = option === undefined ? undefined : appIconGlyph(option.icon);
  if (glyph === undefined) throw new Error('Not a Bot icon.');
  // Loaded here, not imported: Next's server layers refuse a static import.
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { ink, tile } = deriveBotColors(
    { kind: 'theme', key: icon.color },
    LIGHT_THEME,
  );
  const artwork = renderToStaticMarkup(
    createElement(glyph, { size: GLYPH, exactSize: true, color: ink }),
  );
  const inset = (SIDE - GLYPH) / 2;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${SIDE}" height="${SIDE}" viewBox="0 0 ${SIDE} ${SIDE}">` +
    `<rect width="${SIDE}" height="${SIDE}" rx="${CORNER}" fill="${tile}"/>` +
    `<g transform="translate(${inset} ${inset})" color="${ink}">${artwork}</g>` +
    `</svg>`;
  return sharp(Buffer.from(svg)).png({ compressionLevel: 9 }).toBuffer();
}

const drawn = new Map<string, Promise<Buffer>>();

/** The pair's PNG; rejects when it can't be drawn. */
export function botIconAvatarPng(icon: BotIconAvatar): Promise<Buffer> {
  const key = `${icon.name}/${icon.color}`;
  const cached = drawn.get(key);
  if (cached !== undefined) return cached;
  const png = draw(icon);
  drawn.set(key, png);
  png.catch(() => drawn.delete(key));
  return png;
}
