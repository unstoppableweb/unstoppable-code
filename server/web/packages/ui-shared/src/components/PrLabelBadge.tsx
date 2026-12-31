import type { CSSProperties, JSX } from 'react';
import { Tooltip } from '../primitives/Tooltip';
import { BADGE_BASE_CLASS, badgeClassName } from '../lib/badge';

export interface PrLabelBadgeProps {
  name: string;
  color: string;
  description?: string | null;
  dataTestId?: string;
}

const HEX_COLOR = /^#?([0-9a-fA-F]{6})$/;

interface Rgb {
  r: number;
  g: number;
  b: number;
}

interface Hsl {
  h: number;
  s: number;
  l: number;
}

function parseHex(color: string): Rgb | null {
  const match = HEX_COLOR.exec(color.trim());
  if (!match) {
    return null;
  }
  const value = parseInt(match[1], 16);
  return {
    r: (value >> 16) & 0xff,
    g: (value >> 8) & 0xff,
    b: value & 0xff,
  };
}

function rgbToHsl({ r, g, b }: Rgb): Hsl {
  const rf = r / 255;
  const gf = g / 255;
  const bf = b / 255;
  const max = Math.max(rf, gf, bf);
  const min = Math.min(rf, gf, bf);
  const delta = max - min;
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (delta !== 0) {
    s = delta / (1 - Math.abs(2 * l - 1));
    if (max === rf) {
      h = ((gf - bf) / delta) % 6;
    } else if (max === gf) {
      h = (bf - rf) / delta + 2;
    } else {
      h = (rf - gf) / delta + 4;
    }
    h *= 60;
    if (h < 0) {
      h += 360;
    }
  }
  return { h: Math.round(h), s: Math.round(s * 100), l: Math.round(l * 100) };
}

function perceivedLightness({ r, g, b }: Rgb): number {
  return (r * 0.2126 + g * 0.7152 + b * 0.0722) / 255;
}

const DARK_LIGHTNESS_THRESHOLD = 0.6;
const DARK_BACKGROUND_ALPHA = 0.18;
const DARK_BORDER_ALPHA = 0.3;
const LIGHT_BORDER = 'rgba(0, 0, 0, 0.12)';

interface LabelColorStyle extends CSSProperties {
  '--pr-label-bg': string;
  '--pr-label-fg': string;
  '--pr-label-border': string;
  '--pr-label-bg-dark': string;
  '--pr-label-fg-dark': string;
  '--pr-label-border-dark': string;
}

function computeLabelColors(rgb: Rgb): LabelColorStyle {
  const { r, g, b } = rgb;
  const hsl = rgbToHsl(rgb);
  const lightness = perceivedLightness(rgb);

  const yiq = (r * 299 + g * 587 + b * 114) / 1000;
  const solidText = yiq >= 128 ? '#000000' : '#ffffff';

  const lightenBy = Math.max(0, DARK_LIGHTNESS_THRESHOLD - lightness) * 100;
  const darkL = Math.min(100, Math.round(hsl.l + lightenBy));

  return {
    '--pr-label-bg': `rgb(${r}, ${g}, ${b})`,
    '--pr-label-fg': solidText,
    '--pr-label-border': LIGHT_BORDER,
    '--pr-label-bg-dark': `rgba(${r}, ${g}, ${b}, ${DARK_BACKGROUND_ALPHA})`,
    '--pr-label-fg-dark': `hsl(${hsl.h}, ${hsl.s}%, ${darkL}%)`,
    '--pr-label-border-dark': `hsla(${hsl.h}, ${hsl.s}%, ${darkL}%, ${DARK_BORDER_ALPHA})`,
  };
}

const LABEL_CLASS = `${BADGE_BASE_CLASS} max-w-full truncate canopy-pr-label`;
const FALLBACK_CLASS = `${badgeClassName('neutral')} max-w-full truncate`;

export function PrLabelBadge({
  name,
  color,
  description,
  dataTestId,
}: PrLabelBadgeProps): JSX.Element {
  const rgb = parseHex(color);
  return (
    <Tooltip
      label={description}
      clamp
      disabled={!description}
      replayBlock
      showOnTouch
    >
      <span
        data-testid={dataTestId}
        style={rgb ? computeLabelColors(rgb) : undefined}
        {...(description
          ? {
              role: 'img',
              tabIndex: 0,
              'aria-label': `${name}: ${description}`,
            }
          : {})}
        className={`${rgb ? LABEL_CLASS : FALLBACK_CLASS}${description ? ' focus-ring' : ''}`}
      >
        {name}
      </span>
    </Tooltip>
  );
}
