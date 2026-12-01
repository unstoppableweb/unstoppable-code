import type { ButtonHTMLAttributes, JSX } from 'react';
import { ControlButton } from '../../primitives/Button';
import { PlusIcon } from '../../icons/AppIcons';

/**
 * The last row of a Settings list: "Add rule", "Add pattern", "Create key".
 * The whole row is the button, with the settings button row's geometry and
 * its edge-to-edge square hover (`SettingsButtonRow`). The plus sits in the
 * 16px mark column, 16px before the label, the geometry of a row that leads
 * with a mark (`SettingsMarkLabel`), in every list. It adds an item to the
 * list above it, or opens the item's form; it never opens another page.
 */
export interface SettingsAddRowProps extends Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'type' | 'className' | 'children' | 'title'
> {
  /** The action, such as "Add rule". */
  readonly label: string;
}

export function SettingsAddRow({
  label,
  ...props
}: SettingsAddRowProps): JSX.Element {
  // The row is the group's child, so its first and last positions decide
  // which of the highlight's corners follow the group's rounded ones.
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
