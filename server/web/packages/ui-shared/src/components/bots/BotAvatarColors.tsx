import { useMemo, type JSX } from 'react';
import { SIDEBAR_ITEM_GROUP_COLORS } from '@canopy/protocol/sidebar';
import { BOT_AVATAR_ACCENTS, type BotColor } from '@canopy/protocol/bot-glyph';
import {
  deriveBotColors,
  normalizeBotHex,
  type BotColorTheme,
} from '../../lib/bot-colors';
import {
  ColorSwatchPicker,
  type ColorSwatchOption,
} from '../ColorSwatchPicker';

interface AvatarSwatch extends ColorSwatchOption {
  readonly choice: BotColor;
  readonly hue: number | null;
  readonly order: number;
}

const presets: readonly BotColor[] = [
  ...SIDEBAR_ITEM_GROUP_COLORS.map((key): BotColor => ({ kind: 'theme', key })),
  ...BOT_AVATAR_ACCENTS.map(({ hex }): BotColor => ({ kind: 'custom', hex })),
];

function hueDistance(left: number | null, right: number | null): number {
  if (left === null || right === null) return left === right ? 0 : Infinity;
  const difference = Math.abs(left - right);
  return Math.min(difference, 360 - difference);
}

function keyOf(color: BotColor): string {
  return color.kind === 'theme'
    ? color.key
    : (normalizeBotHex(color.hex) ?? '');
}

export function BotAvatarColors({
  color,
  custom,
  theme,
  disabled,
  onChange,
}: {
  readonly color: BotColor;
  readonly custom: string | undefined;
  readonly theme: BotColorTheme | null;
  readonly disabled: boolean;
  readonly onChange: (color: BotColor) => void;
}): JSX.Element {
  const options = useMemo(() => {
    const swatch = (choice: BotColor): AvatarSwatch => {
      const resolved = theme && deriveBotColors(choice, theme);
      const hue = resolved?.swatchHue ?? null;
      return {
        choice,
        hue,
        order: hue === null ? -1 : hue < 15 ? hue + 360 : hue,
        value: keyOf(choice),
        label: hue === null ? 'Neutral' : 'Color',
        color: resolved?.swatch ?? 'var(--fg-secondary)',
      };
    };
    const palette = presets.map(swatch);
    const saved = custom && normalizeBotHex(custom);
    if (saved && !palette.some((option) => option.value === saved)) {
      const selected = swatch({ kind: 'custom', hex: saved });
      let closest = Infinity;
      let index = palette.findIndex((option) => option.value !== 'neutral');
      palette.forEach((option, i) => {
        if (option.value === 'neutral') return;
        const distance = hueDistance(option.hue, selected.hue);
        if (distance < closest) {
          closest = distance;
          index = i;
        }
      });
      palette[index] = selected;
    }
    return palette.sort((a, b) => a.order - b.order);
  }, [theme, custom]);
  return (
    <ColorSwatchPicker
      label="Avatar color"
      size="avatar"
      disabled={disabled}
      value={keyOf(color)}
      palette={options}
      onChange={(key): void => {
        const selected = options.find((option) => option.value === key);
        if (selected) onChange(selected.choice);
      }}
    />
  );
}
