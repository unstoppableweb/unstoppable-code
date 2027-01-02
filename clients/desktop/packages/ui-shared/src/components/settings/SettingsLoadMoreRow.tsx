import type { ButtonHTMLAttributes, JSX } from 'react';
import { ControlButton } from '../../primitives/Button';
import { LoadingSpinner } from '../../primitives/LoadingSpinner';
import { ChevronDownIcon } from '../../icons/AppIcons';

export interface SettingsLoadMoreRowProps extends Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'type' | 'className' | 'children' | 'title'
> {
  readonly loading?: boolean;
  readonly label?: string;
}

export function SettingsLoadMoreRow({
  loading = false,
  label = 'Load more',
  disabled,
  onClick,
  ...props
}: SettingsLoadMoreRowProps): JSX.Element {
  return (
    <div className="group/settings-button-row flex">
      <ControlButton
        {...props}
        type="button"
        data-settings-control="row"
        presentation="settings-select-row"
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
