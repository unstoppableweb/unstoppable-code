import type { JSX, ReactNode } from 'react';
import { ControlButton } from '../../primitives/Button';
import { Kbd } from '../../primitives/Kbd';
import { SettingsRowsRow } from './SettingsRows';

export interface SettingsShortcutRowProps {
  readonly label: ReactNode;
  readonly description?: ReactNode;
  readonly shortcut: string | null;
  readonly emptyLabel?: string;
  readonly onClick?: () => void;
  readonly disabled?: boolean;
  readonly dataTestId?: string;
  readonly buttonTestId?: string;
  readonly keysTestId?: string;
}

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
