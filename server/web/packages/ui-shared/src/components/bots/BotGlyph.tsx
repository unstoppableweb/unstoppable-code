'use client';

import { useRef, useState, type JSX } from 'react';
import {
  botGlyphColor,
  botImageSource,
  type BotGlyph as BotGlyphValue,
} from '@canopy/protocol/bot-glyph';
import { AppAdvisorIcon, Bot } from '../../icons/AppIcons';
import type { IconSize } from '../../icons/icon-size';
import { deriveBotColors } from '../../lib/bot-colors';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '../../lib/replay-privacy';
import { BOT_ICON_OPTIONS } from './bot-icons';
import { useBotColorTheme } from './useBotColorTheme';

export type BotGlyphSize = 'xs' | 'sm' | 'md' | 'lg' | 'xl';
export interface BotGlyphProps {
  readonly value: BotGlyphValue;
  readonly size?: BotGlyphSize;
  /** Omit beside a visible Bot name; decorative by default. */
  readonly label?: string;
  /**
   * `false` draws an emoji on its own, without the muted tile behind it, as
   * a sidebar row does. The default and icon glyphs keep their tiles.
   */
  readonly emojiTile?: boolean;
}
const SIDE = {
  xs: 'h-4 w-4',
  sm: 'h-5 w-5',
  md: 'h-8 w-8',
  lg: 'h-12 w-12',
  // A shared Bot's landing card (CAN-10052).
  xl: 'h-16 w-16',
} as const;
const CORNER = {
  xs: 'rounded',
  sm: 'rounded-md',
  md: 'rounded-lg',
  lg: 'rounded-xl',
  xl: 'rounded-2xl',
} as const;
// The DESIGN.md scale takes precedence over the mock's off-scale 11/13/26px.
const ICON: Readonly<Record<BotGlyphSize, IconSize>> = {
  xs: 'xs',
  sm: 'xs',
  md: 'lg',
  lg: '2xl',
  // The icon scale stops at 24px.
  xl: '2xl',
};
const EMOJI = {
  xs: 'text-xs',
  sm: 'text-s',
  md: 'text-lg',
  lg: 'text-2xl',
  xl: 'text-3xl',
} as const;

/**
 * User identity exception: an emoji is content, never a control/status icon.
 * The emoji field is user text, so session replay masks it, as it masks the
 * Bot name; manifest icons are fixed artwork and stay visible. An image
 * avatar (CAN-9943) is user content too: replay blocks it, and it draws in
 * a circle. Its bytes were checked when the glyph was read; an image whose
 * body still fails to decode falls back to the default mark.
 */
export function BotGlyph({
  value,
  size = 'sm',
  label,
  emojiTile = true,
}: BotGlyphProps): JSX.Element {
  const ref = useRef<HTMLSpanElement>(null);
  const theme = useBotColorTheme(ref);
  const [brokenSource, setBrokenSource] = useState<string | null>(null);
  const source = value.kind === 'image' ? botImageSource(value) : null;
  const image = source !== null && source !== brokenSource ? source : null;
  const color = botGlyphColor(value);
  const colors = color && theme ? deriveBotColors(color, theme) : null;
  const Glyph =
    value.kind === 'icon'
      ? (BOT_ICON_OPTIONS.find((option) => option.name === value.name)?.icon ??
        Bot)
      : value.kind === 'emoji' || image
        ? null
        : AppAdvisorIcon;
  const tile =
    (value.kind === 'emoji' && !emojiTile) || image ? '' : 'bg-muted ';
  const shape = image ? 'overflow-hidden rounded-full' : CORNER[size];
  return (
    <span
      ref={ref}
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      className={`inline-flex shrink-0 select-none items-center justify-center ${tile}fg-secondary leading-none ${SIDE[size]} ${shape}`}
      style={
        colors && value.kind === 'icon'
          ? { color: colors.ink, backgroundColor: colors.tile }
          : undefined
      }
    >
      {Glyph ? (
        <Glyph size={ICON[size]} aria-hidden="true" />
      ) : image ? (
        <img
          src={image}
          alt=""
          draggable={false}
          className={`h-full w-full object-cover ${REPLAY_BLOCK_CLASS}`}
          onError={() => setBrokenSource(image)}
        />
      ) : value.kind === 'emoji' ? (
        <span className={`${EMOJI[size]} ${REPLAY_MASK_CLASS}`}>
          {value.emoji}
        </span>
      ) : null}
    </span>
  );
}
