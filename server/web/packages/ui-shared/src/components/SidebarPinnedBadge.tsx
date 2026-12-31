import type { JSX } from 'react';
import { PinFilledIcon } from '../icons/AppIcons';

export const SIDEBAR_PINNED_LABEL = 'Pinned';

export const SIDEBAR_PINNED_BADGE_FADE_CLASSNAME =
  'pointer-events-none transition-opacity pointer-fine:group-hover/sidebar-item:opacity-0 pointer-fine:group-focus-within/sidebar-item:opacity-0';

export interface SidebarPinnedBadgeProps {
  testId: string;
  className?: string;
  fadeOnRowHover?: boolean;
  hideOnCoarsePointer?: boolean;
  forceHidden?: boolean;
  footprint?: 'glyph' | 'status';
}

export function SidebarPinnedBadge({
  testId,
  className,
  fadeOnRowHover = true,
  hideOnCoarsePointer = false,
  forceHidden = false,
  footprint = 'glyph',
}: SidebarPinnedBadgeProps): JSX.Element {
  const classNames = [
    footprint === 'status'
      ? 'inline-flex h-5 w-5 shrink-0 items-center justify-center fg-secondary'
      : 'inline-flex h-3 w-3 shrink-0 items-center justify-center fg-secondary',
    fadeOnRowHover ? SIDEBAR_PINNED_BADGE_FADE_CLASSNAME : '',
    hideOnCoarsePointer ? 'pointer-coarse:opacity-0' : '',
    forceHidden ? 'opacity-0' : '',
    className ?? '',
  ]
    .filter((entry) => entry !== '')
    .join(' ');
  return (
    <span
      className={classNames}
      role="img"
      aria-label={SIDEBAR_PINNED_LABEL}
      data-testid={testId}
    >
      <PinFilledIcon size={12} aria-hidden="true" />
    </span>
  );
}
