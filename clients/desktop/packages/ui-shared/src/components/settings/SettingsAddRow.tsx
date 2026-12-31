import type { ButtonHTMLAttributes, JSX } from 'react';
import { ControlButton } from '../../primitives/Button';
import { PlusIcon } from '../../icons/AppIcons';

export interface SettingsAddRowProps extends Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'type' | 'className' | 'children' | 'title'
> {
  readonly label: string;
}

export function SettingsAddRow({
  label,
  ...props
}: SettingsAddRowProps): JSX.Element {
  return (
    <div className="group/settings-button-row flex">
      <ControlButton
        {...props}
        type="button"
        data-settings-control="row"
        presentation="settings-select-row"
      >
        <span className="flex min-w-0 items-center gap-4 text-s font-medium fg-primary">
          <span
            data-settings-row-mark=""
            className="flex size-4 shrink-0 items-center justify-center fg-secondary"
          >
            <PlusIcon size="md" aria-hidden />
          </span>
          <span className="min-w-0 truncate">{label}</span>
        </span>
      </ControlButton>
    </div>
  );
}
