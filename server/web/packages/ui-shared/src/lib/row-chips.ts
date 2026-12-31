import { BADGE_BASE_CLASS, badgeClassName, type BadgeTone } from './badge';
import type { OperationalStatus } from './operational-status-colors';

export const HAIRLINE_INSET_RING_CLASS =
  'ring-[length:var(--border-hairline)] ring-inset';

export const STATUS_BADGE_BASE_CLASS = BADGE_BASE_CLASS;

export type StatusBadgeTone = OperationalStatus | 'warning' | 'neutral';

export interface StatusBadgeClassNameOptions {
  readonly muted?: boolean;
}

const STATUS_BADGE_TONE: Readonly<Record<StatusBadgeTone, BadgeTone>> = {
  unread: 'info',
  active: 'info',
  failed: 'danger',
  success: 'success',
  merged: 'special',
  paused: 'neutral',
  warning: 'warning',
  neutral: 'neutral',
};

export function statusBadgeTone(tone: StatusBadgeTone): BadgeTone {
  return STATUS_BADGE_TONE[tone];
}

export function statusBadgeClassName(
  tone: StatusBadgeTone,
  options: StatusBadgeClassNameOptions = {},
): string {
  return badgeClassName(STATUS_BADGE_TONE[tone], {
    muted: options.muted === true,
  });
}

export const SECONDARY_SURFACE_SHELL_CLASS =
  'bg-quaternary shadow-sm ring-[length:var(--border-hairline)] ring-line-secondary';

export const SECONDARY_SURFACE_HOVER_CLASS =
  'hover:[background-image:linear-gradient(var(--bg-subtle),var(--bg-subtle))]';

export const SECONDARY_SURFACE_OPEN_CLASS =
  'aria-expanded:[background-image:linear-gradient(var(--bg-subtle),var(--bg-subtle))]';

export const SECONDARY_SURFACE_CLASS = `${SECONDARY_SURFACE_SHELL_CLASS} ${SECONDARY_SURFACE_HOVER_CLASS}`;
