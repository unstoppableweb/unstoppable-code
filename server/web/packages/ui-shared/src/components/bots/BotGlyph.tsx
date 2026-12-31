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
import { AgentStateGlyph } from '../AgentStateGlyph';
import { BotShapeMark } from './BotShapeMark';
import { readBotShape, sidebarBotGlyph } from './bot-shapes';
import { BOT_ICON_OPTIONS } from './bot-icons';
import { useBotColorTheme } from './useBotColorTheme';

export type BotGlyphSize = 'xs' | 'sm' | 'md' | 'lg' | 'xl';
export interface BotGlyphProps {
  readonly value: BotGlyphValue;
  readonly size?: BotGlyphSize;
  readonly label?: string;
  readonly sidebarBotId?: string;
  readonly working?: boolean;
  readonly emojiTile?: boolean;
}
const SIDE = {
  xs: 'h-4 w-4',
  sm: 'h-5 w-5',
  md: 'h-8 w-8',
  lg: 'h-12 w-12',
  xl: 'h-16 w-16',
} as const;
const CORNER = {
  xs: 'rounded',
  sm: 'rounded-md',
  md: 'rounded-lg',
  lg: 'rounded-xl',
  xl: 'rounded-2xl',
} as const;
const ICON: Readonly<Record<BotGlyphSize, IconSize>> = {
  xs: 'xs',
  sm: 'xs',
  md: 'lg',
  lg: '2xl',
  xl: '2xl',
};
const EMOJI = {
  xs: 'text-xs',
  sm: 'text-s',
  md: 'text-lg',
  lg: 'text-2xl',
  xl: 'text-3xl',
} as const;

export function BotGlyph({
  value: stored,
  sidebarBotId,
  working = false,
  size = 'sm',
  label,
  emojiTile = true,
}: BotGlyphProps): JSX.Element {
  const value = sidebarBotId ? sidebarBotGlyph(sidebarBotId, stored) : stored;
  const choice = readBotShape(value);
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
    choice || (value.kind === 'emoji' && !emojiTile) || image
      ? ''
      : 'bg-muted ';
  const shape = image ? 'overflow-hidden rounded-full' : CORNER[size];
  const avatar = (
    <span
      ref={ref}
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      className={`inline-flex shrink-0 select-none items-center justify-center ${tile}fg-secondary leading-none ${SIDE[size]} ${shape}`}
      style={
        colors && value.kind === 'icon'
          ? {
              color: colors.ink,
              backgroundColor: choice ? undefined : colors.tile,
            }
          : undefined
      }
    >
      {choice ? (
        <BotShapeMark {...choice} working={working} />
      ) : Glyph ? (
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
  if (!sidebarBotId) return avatar;
  return (
    <span className="relative inline-flex">
      {avatar}
      {working && !choice && (
        <span
          className="absolute -left-1 bottom-0 inline-flex rounded-full bg-sidebar"
          aria-hidden="true"
        >
          <AgentStateGlyph state="working" sizePx={12} tooltip={false} />
        </span>
      )}
    </span>
  );
}
