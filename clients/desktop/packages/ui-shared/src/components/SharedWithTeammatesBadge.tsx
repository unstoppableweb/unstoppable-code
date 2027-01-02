import type { JSX } from 'react';
import { HoverCard } from '../primitives/HoverCard';
import { ShareIcon } from '../icons/AppIcons';

export const SHARED_WITH_TEAMMATES_LABEL = 'Shared with teammates';

export interface SharedWithTeammatesBadgeProps {
  className?: string;
  testIdSuffix?: string;
  fadeOnRowHover?: boolean;
}

export function SharedWithTeammatesBadge({
  className,
  testIdSuffix,
  fadeOnRowHover = false,
}: SharedWithTeammatesBadgeProps): JSX.Element {
  const glyphClassName = [
    'inline-flex h-3 w-3 shrink-0 items-center justify-center fg-quaternary',
    fadeOnRowHover
      ? 'pointer-events-none transition-opacity pointer-fine:group-hover/sidebar-item:opacity-0 pointer-fine:group-focus-within/sidebar-item:opacity-0'
      : '',
    fadeOnRowHover ? (className ?? '') : '',
  ]
    .filter((entry) => entry !== '')
    .join(' ');

  const wrapperClassName = `shrink-0 ${className ?? ''}`;

  return (
    <HoverCard
      disabled={fadeOnRowHover}
      surfaceClassName="w-max"
      surfacePadding="relaxed"
      triggerWrapperClassName={wrapperClassName}
      content={
        <div className="text-xs fg-primary">{SHARED_WITH_TEAMMATES_LABEL}</div>
      }
    >
      <span
        className={glyphClassName}
        role="img"
        aria-label={SHARED_WITH_TEAMMATES_LABEL}
        data-testid={
          testIdSuffix
            ? `worktree-row-shared-badge${testIdSuffix}`
            : 'worktree-row-shared-badge'
        }
      >
        <ShareIcon size={12} />
      </span>
    </HoverCard>
  );
}
