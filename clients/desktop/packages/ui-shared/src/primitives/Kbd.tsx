import type { JSX } from 'react';
import {
  SHORTCUT_MODIFIER_GLYPHS,
  shortcutGlyphSitsLow,
  splitShortcutKeys,
} from '../lib/shortcut-keys';

const KBD_CAP_CLASS_NAME =
  'inline-flex h-4.5 min-w-4.5 items-center justify-center whitespace-nowrap bg-muted px-1.25 font-sans text-2xs font-normal leading-none tabular-nums fg-tertiary';

export type KbdNest =
  | 'field'
  | 'field-md'
  | 'tooltip'
  | 'option-row'
  | 'settings-row';

const KBD_CORNER_CLASS_NAME: Readonly<Record<KbdNest | 'none', string>> = {
  none: 'rounded-full',
  field: 'rounded-kbd-field',
  'field-md': 'rounded-kbd-field-md',
  tooltip: 'rounded-kbd-tooltip',
  'option-row': 'rounded-kbd-option-row',
  'settings-row': 'rounded-kbd-field',
};

function capGlyphClassName(key: string): string | undefined {
  if (SHORTCUT_MODIFIER_GLYPHS.has(key)) return 'text-xs leading-none';
  if (shortcutGlyphSitsLow(key)) return '-translate-y-px';
  return undefined;
}

export interface KbdProps {
  shortcut: string | readonly string[];
  nest?: KbdNest;
  className?: string;
  'aria-hidden'?: boolean;
  'data-testid'?: string;
}

export function Kbd({
  shortcut,
  nest,
  className = '',
  'aria-hidden': ariaHidden,
  'data-testid': testId = 'kbd',
}: KbdProps): JSX.Element {
  const keys =
    typeof shortcut === 'string' ? splitShortcutKeys(shortcut) : shortcut;
  return (
    <span
      aria-hidden={ariaHidden}
      className={`inline-flex shrink-0 items-center gap-0.75 align-middle ${className}`}
      data-testid={testId}
    >
      {keys.map((key, index) => (
        <kbd
          key={`${key}-${index}`}
          className={`${KBD_CAP_CLASS_NAME} ${KBD_CORNER_CLASS_NAME[nest ?? 'none']}`}
        >
          <span className={capGlyphClassName(key)}>{key}</span>
        </kbd>
      ))}
    </span>
  );
}
