import type { ButtonHTMLAttributes, JSX } from 'react';
import { ControlButton } from '../../primitives/Button';
import { LoadingSpinner } from '../../primitives/LoadingSpinner';
import { ChevronDownIcon } from '../../icons/AppIcons';

/**
 * The last row of a paged Settings list (Invoices): "Load more" as one of
 * the list's own rows instead of a button under the box (Daniil,
 * 2026-11-30). It has `SettingsAddRow`'s geometry: the whole row is the
 * button with the settings row's edge-to-edge hover, and the down chevron
 * sits in the 16px mark column, 16px before the label. While the next page
 * loads, a spinner takes the chevron's place and the label keeps its verb,
 * so the row never changes size.
 */
export interface SettingsLoadMoreRowProps extends Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'type' | 'className' | 'children' | 'title'
> {
  /** The next page is being read. */
  readonly loading?: boolean;
  /** Defaults to "Load more". */
  readonly label?: string;
}

export function SettingsLoadMoreRow({
  loading = false,
  label = 'Load more',
  disabled,
  onClick,
  ...props
}: SettingsLoadMoreRowProps): JSX.Element {
  // The row is the group's child, so its first and last positions decide
  // which of the highlight's corners follow the group's rounded ones.
  return (
    <div className="group/settings-button-row flex">
      <ControlButton
        {...props}
        type="button"
        data-settings-control="row"
        presentation="settings-select-row"
        // A busy row stays focusable and announces itself as busy; a press
        // while it loads does nothing.
        aria-busy={loading || undefined}
        aria-disabled={loading || undefined}
        disabled={disabled}
        onClick={loading ? undefined : onClick}
      >
        <span className="flex min-w-0 items-center gap-4 text-s font-medium fg-secondary">
          <span
            data-settings-row-mark=""
            className="flex size-4 shrink-0 items-center justify-center"
          >
            {loading ? (
              <LoadingSpinner tone="secondary" sizePx={14} decorative />
            ) : (
              <ChevronDownIcon size="md" aria-hidden />
            )}
          </span>
          <span className="min-w-0 truncate">{label}</span>
        </span>
      </ControlButton>
    </div>
  );
}
