export type BadgeTone =
  | 'neutral'
  | 'info'
  | 'success'
  | 'warning'
  | 'danger'
  | 'special';

export type BadgeSize = 'regular' | 'compact';

export const BADGE_BASE_CLASS =
  'inline-flex h-4.5 shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-1.75 text-2xs font-medium leading-none';

export const BADGE_COMPACT_BASE_CLASS =
  'inline-flex h-4 shrink-0 items-center gap-0.5 whitespace-nowrap rounded-sm px-1 text-3xs font-medium leading-none';

export const BADGE_BASE_CLASS_BY_SIZE: Readonly<Record<BadgeSize, string>> = {
  regular: BADGE_BASE_CLASS,
  compact: BADGE_COMPACT_BASE_CLASS,
};

const BADGE_DOT_CLASS =
  "before:size-1.5 before:shrink-0 before:rounded-full before:content-['']";

const BADGE_DOT_TONE_CLASS: Readonly<Record<BadgeTone, string>> = {
  neutral: '',
  info: `${BADGE_DOT_CLASS} before:bg-fg-info`,
  success: `${BADGE_DOT_CLASS} before:bg-fg-success-strong`,
  warning: `${BADGE_DOT_CLASS} before:bg-fg-warning`,
  danger: `${BADGE_DOT_CLASS} before:bg-fg-destructive-strong`,
  special: `${BADGE_DOT_CLASS} before:bg-fg-special-strong`,
};

export const BADGE_TONE_CLASS: Readonly<Record<BadgeTone, string>> = {
  neutral: 'bg-muted fg-secondary',
  info: `bg-muted fg-primary ${BADGE_DOT_TONE_CLASS.info}`,
  success: `bg-muted fg-primary ${BADGE_DOT_TONE_CLASS.success}`,
  warning: `bg-muted fg-primary ${BADGE_DOT_TONE_CLASS.warning}`,
  danger: `bg-muted fg-primary ${BADGE_DOT_TONE_CLASS.danger}`,
  special: `bg-muted fg-primary ${BADGE_DOT_TONE_CLASS.special}`,
};

export const BADGE_MUTED_TONE_CLASS: Readonly<Record<BadgeTone, string>> = {
  neutral: 'bg-subtle fg-tertiary',
  info: `bg-subtle fg-tertiary ${BADGE_DOT_TONE_CLASS.info} before:opacity-60`,
  success: `bg-subtle fg-tertiary ${BADGE_DOT_TONE_CLASS.success} before:opacity-60`,
  warning: `bg-subtle fg-tertiary ${BADGE_DOT_TONE_CLASS.warning} before:opacity-60`,
  danger: `bg-subtle fg-tertiary ${BADGE_DOT_TONE_CLASS.danger} before:opacity-60`,
  special: `bg-subtle fg-tertiary ${BADGE_DOT_TONE_CLASS.special} before:opacity-60`,
};

const BADGE_WITH_ICON_TONE_CLASS: Readonly<Record<BadgeTone, string>> = {
  neutral: 'bg-muted fg-secondary',
  info: 'bg-muted fg-primary',
  success: 'bg-muted fg-primary',
  warning: 'bg-muted fg-primary',
  danger: 'bg-muted fg-primary',
  special: 'bg-muted fg-primary',
};

export const BADGE_ICON_TONE_CLASS: Readonly<Record<BadgeTone, string>> = {
  neutral: '',
  info: 'fg-info',
  success: 'fg-success-strong',
  warning: 'fg-warning',
  danger: 'fg-destructive-strong',
  special: 'fg-special-strong',
};

const BADGE_COMPACT_TONE_CLASS: Readonly<Record<BadgeTone, string>> = {
  neutral: 'bg-muted fg-secondary',
  info: 'bg-muted fg-info',
  success: 'bg-muted fg-success-strong',
  warning: 'bg-muted fg-warning-strong',
  danger: 'bg-muted fg-destructive-strong',
  special: 'bg-muted fg-special-strong',
};

const BADGE_COMPACT_MUTED_TONE_CLASS: Readonly<Record<BadgeTone, string>> = {
  neutral: 'bg-subtle fg-tertiary',
  info: 'bg-subtle fg-info/70',
  success: 'bg-subtle fg-success-strong/70',
  warning: 'bg-subtle fg-warning-strong/70',
  danger: 'bg-subtle fg-destructive-strong/70',
  special: 'bg-subtle fg-special-strong/70',
};

export const BADGE_ICON_CLASS = 'size-3 shrink-0';

export const BADGE_ICON_BY_SIZE: Readonly<
  Record<BadgeSize, { readonly className: string; readonly px: number }>
> = {
  regular: { className: BADGE_ICON_CLASS, px: 12 },
  compact: { className: 'size-2.5 shrink-0', px: 10 },
};

export const BADGE_SOLID_BASE_CLASS =
  'inline-flex h-5 shrink-0 items-center whitespace-nowrap rounded-[max(6px,calc(var(--radius-row)-4px))] px-1.5 text-3xs font-medium leading-none';

export const BADGE_SOLID_TONE_CLASS: Readonly<Record<BadgeTone, string>> = {
  neutral: 'bg-muted fg-primary',
  info: 'bg-info fg-emphasis',
  success: 'bg-success fg-emphasis',
  warning: 'bg-warning fg-emphasis',
  danger: 'bg-destructive fg-emphasis',
  special: 'bg-special fg-emphasis',
};

export type BadgeVariant = 'tint' | 'solid';

export interface BadgeClassNameOptions {
  readonly muted?: boolean;
  readonly size?: BadgeSize;
  readonly variant?: BadgeVariant;
  readonly withIcon?: boolean;
}

export function badgeClassName(
  tone: BadgeTone,
  options: BadgeClassNameOptions = {},
): string {
  if (options.variant === 'solid') {
    return `${BADGE_SOLID_BASE_CLASS} ${BADGE_SOLID_TONE_CLASS[tone]}`;
  }
  const size = options.size ?? 'regular';
  const muted = options.muted === true;
  const toneClass =
    size === 'compact'
      ? (muted ? BADGE_COMPACT_MUTED_TONE_CLASS : BADGE_COMPACT_TONE_CLASS)[
          tone
        ]
      : muted
        ? options.withIcon === true
          ? 'bg-subtle fg-tertiary'
          : BADGE_MUTED_TONE_CLASS[tone]
        : (options.withIcon === true
            ? BADGE_WITH_ICON_TONE_CLASS
            : BADGE_TONE_CLASS
          )[tone];
  return `${BADGE_BASE_CLASS_BY_SIZE[size]} ${toneClass}`;
}

export const BADGE_COUNT_CAP = 99;

export function formatBadgeCount(
  value: number,
  cap: number = BADGE_COUNT_CAP,
): string {
  if (!Number.isFinite(value) || value <= 0) {
    return '0';
  }
  const whole = Math.floor(value);
  return whole > cap ? `${cap}+` : String(whole);
}

export type CountTone = 'neutral' | 'unread' | 'attention';

export const LABEL_COUNT_CLASS = 'tabular-nums fg-quaternary';

export const ICON_COUNT_BASE_CLASS =
  'inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full px-1 text-3xs font-medium leading-none tabular-nums';

export const ICON_COUNT_TONE_CLASS: Readonly<Record<CountTone, string>> = {
  neutral: 'bg-quaternary fg-primary shadow-xs',
  unread: 'bg-fg-info fg-emphasis',
  attention: 'bg-fg-warning fg-emphasis',
};

export function iconCountClassName(tone: CountTone): string {
  return `${ICON_COUNT_BASE_CLASS} ${ICON_COUNT_TONE_CLASS[tone]}`;
}

export type DotTone =
  | 'unread'
  | 'attention'
  | 'filter'
  | 'working'
  | 'success'
  | 'danger'
  | 'pending';

export const DOT_BASE_CLASS = 'inline-block size-1.5 shrink-0 rounded-full';

export type DotSize = 'small' | 'regular' | 'large';

export const DOT_LARGE_BASE_CLASS = 'inline-block size-2 shrink-0 rounded-full';

const DOT_BASE_CLASS_BY_SIZE: Readonly<Record<DotSize, string>> = {
  small: 'inline-block size-1.25 shrink-0 rounded-full',
  regular: DOT_BASE_CLASS,
  large: DOT_LARGE_BASE_CLASS,
};

export const DOT_TONE_CLASS: Readonly<Record<DotTone, string>> = {
  unread: 'bg-fg-info',
  attention: 'bg-fg-warning',
  filter: 'bg-fg-quaternary',
  working: 'bg-fg-success-strong',
  success: 'bg-fg-success-strong',
  danger: 'bg-fg-destructive-strong',
  pending: 'bg-fg-quaternary/50',
};

export type DotVariant = 'solid' | 'ring';

export const DOT_RING_TONE_CLASS: Readonly<Record<DotTone, string>> = {
  unread: 'ring-fg-info',
  attention: 'ring-fg-warning',
  filter: 'ring-fg-tertiary',
  working: 'ring-fg-success-strong',
  success: 'ring-fg-success-strong',
  danger: 'ring-fg-destructive-strong',
  pending: 'ring-fg-quaternary',
};

export function dotClassName(
  tone: DotTone,
  size: DotSize = 'regular',
  variant: DotVariant = 'solid',
): string {
  return variant === 'ring'
    ? `${DOT_BASE_CLASS_BY_SIZE[size]} ring-2 ring-inset ${DOT_RING_TONE_CLASS[tone]}`
    : `${DOT_BASE_CLASS_BY_SIZE[size]} ${DOT_TONE_CLASS[tone]}`;
}
