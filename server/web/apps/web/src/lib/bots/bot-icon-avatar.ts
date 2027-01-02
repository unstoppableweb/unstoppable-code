import 'server-only';
import Color from 'colorjs.io';
import { createElement } from 'react';
import sharp from 'sharp';
import { BOT_AVATAR_ACCENTS, type BotColor } from '@canopy/protocol/bot-glyph';
import type { BotIconAvatar } from '@canopy/protocol/bots/bot-trigger-reply';
import { SIDEBAR_ITEM_GROUP_COLORS } from '@canopy/protocol/sidebar';
import { BOT_ICON_OPTIONS } from '@canopy/ui-shared/components/bots/bot-icons';
import { BITMAP_AVATARS } from '@canopy/ui-shared/components/bots/bot-portraits';
import { appIconGlyph } from '@canopy/ui-shared/icons/AppIcons';
import {
  deriveBotColors,
  type BotColorTheme,
} from '@canopy/ui-shared/lib/bot-colors';

const SIDE = 256;
const GLYPH = 160;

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

function avatarColor(color: BotIconAvatar['color']): BotColor {
  const accent = BOT_AVATAR_ACCENTS.find(({ key }) => key === color);
  if (accent) return { kind: 'custom', hex: accent.hex };
  const key = SIDEBAR_ITEM_GROUP_COLORS.find((key) => key === color);
  return { kind: 'theme', key: key ?? 'neutral' };
}

async function draw(icon: BotIconAvatar): Promise<Buffer> {
  const { swatch, swatchInk } = deriveBotColors(
    avatarColor(icon.color),
    LIGHT_THEME,
  );
  const fill = new Color(swatch)
    .to('srgb')
    .toGamut({ method: 'clip' })
    .toString({ format: 'hex' });
  const circle = `<circle cx="${SIDE / 2}" cy="${SIDE / 2}" r="${SIDE / 2}" fill="${fill}"/>`;
  const svg = (artwork: string) =>
    sharp(
      Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" width="${SIDE}" height="${SIDE}" viewBox="0 0 ${SIDE} ${SIDE}">${circle}${artwork}</svg>`,
      ),
    ).png({ compressionLevel: 9 });
  const portrait = BITMAP_AVATARS.find(({ id }) => id === icon.name);
  if (portrait) {
    const input = await sharp(Buffer.from(portrait.data, 'base64'))
      .resize(SIDE, SIDE, { kernel: 'nearest' })
      .png()
      .toBuffer();
    return svg('')
      .composite([{ input, blend: 'atop' }])
      .toBuffer();
  }
  const option = BOT_ICON_OPTIONS.find(({ name }) => name === icon.name);
  const glyph = option === undefined ? undefined : appIconGlyph(option.icon);
  if (glyph === undefined) throw new Error('Not a Bot icon.');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const artwork = renderToStaticMarkup(
    createElement(glyph, {
      size: GLYPH,
      exactSize: true,
      color: swatchInk,
      drawnStrokeWidth: (1.5 * SIDE) / 32,
    }),
  );
  const inset = (SIDE - GLYPH) / 2;
  return svg(
    `<g transform="translate(${inset} ${inset})" color="${swatchInk}">${artwork}</g>`,
  ).toBuffer();
}

const drawn = new Map<string, Promise<Buffer>>();

export function botIconAvatarPng(icon: BotIconAvatar): Promise<Buffer> {
  const key = `${icon.name}/${icon.color}`;
  const cached = drawn.get(key);
  if (cached !== undefined) return cached;
  const png = draw(icon);
  drawn.set(key, png);
  png.catch(() => drawn.delete(key));
  return png;
}
