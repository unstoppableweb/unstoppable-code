import type { JSX, ReactNode } from 'react';
import { ControlButton } from '../../primitives/Button';
import { Kbd } from '../../primitives/Kbd';
import { SettingsRowsRow } from './SettingsRows';

export interface SettingsShortcutRowProps {
  readonly label: ReactNode;
  readonly description?: ReactNode;
  /**
   * The whole chord as it is shown (`⌘K`, `Ctrl Shift K`), drawn as one
   * squared cap a key. `null` shows `emptyLabel` in its place.
   */
  readonly shortcut: string | null;
  /** In place of the keys when there are none, such as "Not set". */
  readonly emptyLabel?: string;
  /**
   * Makes the whole row the button, such as one that starts recording new
   * keys. Without it the row only shows its keys.
   */
  readonly onClick?: () => void;
  readonly disabled?: boolean;
  readonly dataTestId?: string;
  /** The test id of the row's button, when it has one. */
  readonly buttonTestId?: string;
  /** The test id of the key caps. */
  readonly keysTestId?: string;
}

/**
 * A Settings row for a keyboard shortcut: what it does on the leading side
 * and its keys, one squared cap a key, on the trailing side. A row
 * whose keys can change is itself the button (the full-width, square
 * highlight of `SettingsButtonRow`); the rest only show their keys.
 */
export function SettingsShortcutRow({
  label,
  description,
  shortcut,
  emptyLabel = 'Not set',
  onClick,
  disabled = false,
  dataTestId,
  buttonTestId,
  keysTestId = 'shortcut-keys',
}: SettingsShortcutRowProps): JSX.Element {
  const keys =
    shortcut === null ? (
      <span className="text-s fg-tertiary">{emptyLabel}</span>
    ) : (
      <Kbd shortcut={shortcut} nest="settings-row" data-testid={keysTestId} />
    );
  if (!onClick) {
    return (
      <SettingsRowsRow
        label={label}
        description={description}
        dataTestId={dataTestId}
        control={keys}
      />
    );
  }
  // The row is the group's child, so its first and last positions decide
  // which of the highlight's corners follow the group's rounded ones.
  return (
    <div className="group/settings-button-row flex" data-testid={dataTestId}>
      <ControlButton
        type="button"
        data-settings-control="row"
        presentation="settings-select-row"
        disabled={disabled}
        onClick={onClick}
        data-testid={buttonTestId}
      >
        <span className="min-w-0 flex-1 flex flex-col gap-0.5">
          <span className="block min-w-0 text-s font-medium fg-primary">
            {label}
          </span>
          {description ? (
            <span className="block text-caption text-pretty fg-secondary">
              {description}
            </span>
          ) : null}
        </span>
        <span className="flex shrink-0 items-center">{keys}</span>
      </ControlButton>
    </div>
  );
}
