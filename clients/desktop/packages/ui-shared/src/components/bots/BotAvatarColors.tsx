import { useMemo, type JSX } from 'react';
import { SIDEBAR_ITEM_GROUP_COLORS } from '@canopy/protocol/sidebar';
import type { BotColor } from '@canopy/protocol/bot-glyph';
import {
  deriveBotColors,
  normalizeBotHex,
  type BotColorTheme,
} from '../../lib/bot-colors';
import { ColorSwatchPicker } from '../ColorSwatchPicker';
import { WORKSPACE_COLOR_PALETTE } from '../workspace-color-palette';

const presets = [
  WORKSPACE_COLOR_PALETTE[3],
  WORKSPACE_COLOR_PALETTE[8],
  WORKSPACE_COLOR_PALETTE[5],
  WORKSPACE_COLOR_PALETTE[7],
].map((hex) => hex.toLowerCase());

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
    const saved = custom && normalizeBotHex(custom);
    const extras =
      saved && !presets.includes(saved)
        ? [saved, ...presets.slice(1)]
        : presets;
    const colors: BotColor[] = [
      ...SIDEBAR_ITEM_GROUP_COLORS.map((key): BotColor => ({
        kind: 'theme',
        key,
      })),
      ...extras.map((hex): BotColor => ({ kind: 'custom', hex })),
    ];
    return colors.map((choice, index) => {
      const resolved = theme && deriveBotColors(choice, theme);
      return {
        choice,
        value: keyOf(choice),
        label: index === 0 ? 'Neutral' : `Color ${index}`,
        color: resolved?.swatch ?? 'var(--fg-secondary)',
        ink: resolved?.swatchInk,
      };
    });
  }, [theme, custom]);
  return (
    <div className="mx-auto w-64 max-w-full px-3 py-5 pointer-coarse:w-72">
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
    </div>
  );
}
