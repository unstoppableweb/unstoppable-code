import { ControlButton } from '../primitives/Button';
import type { JSX } from 'react';
import {
  SIDEBAR_ROW_LEADING_SLOT_CLASSNAME,
  SIDEBAR_ROW_TRAILING_CELL_CLASSNAME,
} from '../primitives/sidebar-item-classes';

export interface SidebarMoreRowProps {
  /** Whether the rest of the list is shown; the row then reads `Less`. */
  readonly expanded: boolean;
  readonly onToggle: () => void;
  /** Full description for assistive tech, starting with the visible label (WCAG Label in Name), e.g. `More, show all 8 chats`. */
  readonly ariaLabel?: string;
  /**
   * A named list behind the row, e.g. `Hidden worktrees` or `Archived`. The
   * label then stays when expanded, and so does the count. Without it the
   * row reads `More` / `Less` and the count shows only while collapsed.
   */
  readonly label?: string;
  /** Items behind the row, on its right in the rows' trailing cell. */
  readonly count?: number;
  readonly testId?: string;
  readonly countTestId?: string;
  /** Raises the row to the 44px touch minimum, like the rows above it. */
  readonly touchTarget?: boolean;
}

/**
 * The `More` / `Less` row under a capped sidebar list. It looks like a
 * project's More row (`MoreRow`): a plain sidebar item whose label sits on
 * the rows' title line and whose count sits in their trailing cell. The
 * caller places it 1px below the last row, the gap the rows keep.
 */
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
      presentation="sidebar-more-row"
      appearance={{ touchTarget: !!touchTarget }}
      aria-expanded={expanded}
      aria-label={ariaLabel}
      data-testid={testId}
      onClick={onToggle}
    >
      {/* The rows' leading column, so the label starts on their title line. */}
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
