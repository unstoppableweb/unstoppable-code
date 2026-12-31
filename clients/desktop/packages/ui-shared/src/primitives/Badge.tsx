import type { JSX, ReactNode } from 'react';
import type { AppIcon } from '../icons/AppIcons';
import { ContinuousMotionSpan } from '../lib/ContinuousMotionSpan';
import {
  BADGE_ICON_BY_SIZE,
  BADGE_ICON_TONE_CLASS,
  badgeClassName,
  dotClassName,
  formatBadgeCount,
  iconCountClassName,
  LABEL_COUNT_CLASS,
  type BadgeSize,
  type BadgeTone,
  type BadgeVariant,
  type CountTone,
  type DotSize,
  type DotTone,
  type DotVariant,
} from '../lib/badge';

export type {
  BadgeSize,
  BadgeTone,
  BadgeVariant,
  CountTone,
  DotSize,
  DotTone,
} from '../lib/badge';

export interface BadgeProps {
  children: ReactNode;
  tone?: BadgeTone;
  size?: BadgeSize;
  icon?: AppIcon;
  muted?: boolean;
  variant?: BadgeVariant;
  className?: string;
  title?: string;
  'aria-label'?: string;
  'data-testid'?: string;
}

export function Badge({
  children,
  tone = 'neutral',
  size = 'regular',
  icon: Icon,
  muted = false,
  variant = 'tint',
  className,
  title,
  'aria-label': ariaLabel,
  'data-testid': testId,
}: BadgeProps): JSX.Element {
  const base = badgeClassName(tone, {
    muted,
    size,
    variant,
    withIcon: Icon !== undefined,
  });
  const icon = BADGE_ICON_BY_SIZE[size];
  const iconTone =
    size === 'regular' && variant === 'tint'
      ? `${BADGE_ICON_TONE_CLASS[tone]}${muted ? ' opacity-60' : ''}`
      : '';
  return (
    <span
      data-testid={testId}
      data-badge-tone={tone}
      data-badge-size={size === 'compact' ? size : undefined}
      data-badge-variant={variant === 'solid' ? variant : undefined}
      title={title}
      aria-label={ariaLabel}
      className={className ? `${base} ${className}` : base}
    >
      {Icon ? (
        <Icon
          className={
            iconTone ? `${icon.className} ${iconTone}` : icon.className
          }
          size={icon.px}
          exactSize
          drawnStrokeWidth={1.5}
          aria-hidden
        />
      ) : null}
      {children}
    </span>
  );
}

export interface CountProps {
  value: number;
  placement?: 'label' | 'icon';
  tone?: CountTone;
  className?: string;
  'aria-hidden'?: boolean;
  'data-testid'?: string;
}

export function Count({
  value,
  placement = 'label',
  tone = 'neutral',
  className,
  'aria-hidden': ariaHidden,
  'data-testid': testId,
}: CountProps): JSX.Element {
  const base =
    placement === 'icon' ? iconCountClassName(tone) : LABEL_COUNT_CLASS;
  const text =
    placement === 'icon'
      ? formatBadgeCount(value)
      : Number.isFinite(value)
        ? String(Math.max(0, Math.floor(value)))
        : '0';
  return (
    <span
      data-testid={testId}
      data-count-tone={placement === 'icon' ? tone : undefined}
      aria-hidden={ariaHidden}
      className={className ? `${base} ${className}` : base}
    >
      {text}
    </span>
  );
}

export interface DotProps {
  tone: DotTone;
  size?: DotSize;
  variant?: DotVariant;
  pulse?: boolean;
  label?: string;
  className?: string;
  'data-testid'?: string;
}

export function Dot({
  tone,
  size = 'regular',
  variant = 'solid',
  pulse = false,
  label,
  className,
  'data-testid': testId,
}: DotProps): JSX.Element {
  const base = dotClassName(tone, size, variant);
  const cls = [base, pulse ? 'canopy-status-pulse' : undefined, className]
    .filter(Boolean)
    .join(' ');
  const Mark = pulse ? ContinuousMotionSpan : 'span';
  if (label !== undefined) {
    return (
      <Mark
        role="img"
        aria-label={label}
        data-testid={testId}
        data-dot-tone={tone}
        data-dot-variant={variant}
        className={cls}
      />
    );
  }
  return (
    <Mark
      aria-hidden
      data-testid={testId}
      data-dot-tone={tone}
      data-dot-variant={variant}
      className={cls}
    />
  );
}
