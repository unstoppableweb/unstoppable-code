'use client';

import {
  useEffect,
  useMemo,
  useState,
  type JSX,
  type ReactNode,
  type Ref,
} from 'react';
import {
  botGlyphColor,
  botPictureSource,
  type BotGlyph as BotGlyphValue,
} from '@canopy/protocol/bot-glyph';
import { AppAdvisorIcon, Bot } from '../../icons/AppIcons';
import type { IconSize } from '../../icons/icon-size';
import { deriveBotColors, type BotColorTheme } from '../../lib/bot-colors';
import { useContinuousMotion } from '../../lib/continuous-motion';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '../../lib/replay-privacy';
import { BotShapeMark } from './BotShapeMark';
import { bitmapAvatarSource } from './bot-portraits';
import { BOT_GLYPH_STROKE, readBotShape } from './bot-shapes';
import { botTileAvatarSvg } from './bot-tile-avatar';
import { BOT_ICON_OPTIONS } from './bot-icons';
import { useBotImagesWithheld } from './BotIdentityDirectory';
import { useBotColorTheme } from './useBotColorTheme';

export type BotGlyphSize = 'xs' | 'sm' | 'md' | 'lg' | 'xl';
export interface BotGlyphProps {
  readonly value: BotGlyphValue;
  readonly size?: BotGlyphSize;
  readonly label?: string;
  readonly botId?: string;
  readonly standIn?: boolean;
  readonly working?: boolean;
  readonly fallback?: ReactNode;
}
const SIDE = {
  xs: 'h-4 w-4',
  sm: 'h-5 w-5',
  md: 'h-8 w-8',
  lg: 'h-12 w-12',
  xl: 'h-16 w-16',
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

function WorkingRing(): JSX.Element {
  const motionRef = useContinuousMotion<HTMLSpanElement>();
  return (
    <span
      ref={motionRef}
      className="pointer-events-none absolute -inset-1/8 animate-ring-spin fg-primary motion-reduce:animate-none"
      aria-hidden="true"
    >
      <svg
        viewBox="0 0 40 40"
        className="size-full -rotate-90"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.5}
      >
        <circle cx="20" cy="20" r="18.75" opacity=".2" />
        <circle
          cx="20"
          cy="20"
          r="18.75"
          strokeLinecap="round"
          strokeDasharray="35 83"
        />
      </svg>
    </span>
  );
}

export function BotGlyph(props: BotGlyphProps): JSX.Element {
  const [host, setHost] = useState<HTMLSpanElement | null>(null);
  const hostRef = useMemo(() => ({ current: host }), [host]);
  const theme = useBotColorTheme(hostRef);
  const color = botGlyphColor(props.value);
  return (
    <BotGlyphTile
      {...props}
      ref={setHost}
      theme={theme}
      accent={color && theme ? deriveBotColors(color, theme).swatch : undefined}
    />
  );
}

export function BotGlyphTile({
  ref,
  theme,
  accent,
  appearance = 'avatar',
  value,
  botId,
  working = false,
  size = 'sm',
  label,
  standIn = false,
  fallback,
}: BotGlyphProps & {
  readonly ref?: Ref<HTMLSpanElement>;
  readonly theme?: BotColorTheme | null;
  readonly accent?: string;
  readonly appearance?: 'avatar' | 'choice';
}): JSX.Element {
  const withheld = useBotImagesWithheld();
  const [brokenSource, setBrokenSource] = useState<string | null>(null);
  useEffect(() => {
    if (brokenSource === null) return undefined;
    const retry = (): void => setBrokenSource(null);
    window.addEventListener('online', retry);
    return (): void => window.removeEventListener('online', retry);
  }, [brokenSource]);
  const stored = botPictureSource(value);
  const picture = stored !== null && stored !== brokenSource ? stored : null;
  const tiled =
    value.kind === 'default' &&
    picture === null &&
    botId !== undefined &&
    (standIn || !withheld);
  const botShape = readBotShape(value);
  const drawn = useMemo(
    () =>
      tiled && botId && theme
        ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(botTileAvatarSvg(botId, theme))}`
        : null,
    [tiled, botId, theme],
  );
  const source = picture ?? drawn ?? bitmapAvatarSource(value) ?? null;
  const image = source !== null && source !== brokenSource ? source : null;
  const Glyph =
    value.kind === 'icon' && !image
      ? (BOT_ICON_OPTIONS.find((option) => option.name === value.name)?.icon ??
        Bot)
      : value.kind === 'emoji' || image
        ? null
        : AppAdvisorIcon;
  if (fallback !== undefined && value.kind === 'default' && !image && !tiled)
    return <>{fallback}</>;
  const surface =
    image && value.kind !== 'icon'
      ? ''
      : value.kind === 'default' || value.kind === 'image'
        ? 'bg-muted fg-secondary'
        : appearance === 'choice'
          ? 'bg-depth fg-primary'
          : 'bg-accent fg-emphasis';
  const avatar = (
    <span
      ref={ref}
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      className={`inline-flex shrink-0 select-none items-center justify-center overflow-hidden rounded-full leading-none ${SIDE[size]} ${surface}`}
      style={{
        backgroundColor: appearance === 'avatar' ? accent : undefined,
      }}
    >
      {botShape ? (
        <BotShapeMark shape={botShape} working={working} />
      ) : Glyph ? (
        <Glyph
          size={ICON[size]}
          drawnStrokeWidth={BOT_GLYPH_STROKE}
          aria-hidden="true"
        />
      ) : image ? (
        <img
          src={image}
          alt=""
          draggable={false}
          referrerPolicy="no-referrer"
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
  if (!botId) return avatar;
  return (
    <span className="relative inline-flex">
      {avatar}
      {working && !botShape && <WorkingRing />}
    </span>
  );
}
