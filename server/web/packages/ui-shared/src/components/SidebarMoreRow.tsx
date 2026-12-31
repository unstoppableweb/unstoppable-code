import { ControlButton } from '../primitives/Button';
import type { JSX } from 'react';
import {
  SIDEBAR_ROW_LEADING_SLOT_CLASSNAME,
  SIDEBAR_ROW_TRAILING_CELL_CLASSNAME,
} from '../primitives/sidebar-item-classes';

export interface SidebarMoreRowProps {
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly ariaLabel?: string;
  readonly label?: string;
  readonly count?: number;
  readonly testId?: string;
  readonly countTestId?: string;
  readonly touchTarget?: boolean;
}

export function SidebarMoreRow({
  expanded,
  onToggle,
  ariaLabel,
  label,
  count,
  testId,
  countTestId,
  touchTarget = false,
}: SidebarMoreRowProps): JSX.Element {
  const shownCount =
    (label !== undefined || !expanded) && count !== undefined && count > 0
      ? count
      : undefined;
  return (
    <ControlButton
      type="button"
      presentation="sidebar-nav"
      appearance={{ grid: 'list', touchTarget }}
      aria-expanded={expanded}
      aria-label={ariaLabel}
      data-testid={testId}
      onClick={onToggle}
    >
      <span className={SIDEBAR_ROW_LEADING_SLOT_CLASSNAME} aria-hidden="true" />
      <span className="min-w-0 truncate-fade">
        {label ?? (expanded ? 'Less' : 'More')}
      </span>
      {shownCount !== undefined && (
        <span
          className={SIDEBAR_ROW_TRAILING_CELL_CLASSNAME}
          data-testid={countTestId}
        >
          {shownCount}
        </span>
      )}
    </ControlButton>
  );
}
