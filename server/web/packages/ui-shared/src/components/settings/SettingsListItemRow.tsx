import { useId, type JSX, type ReactNode } from 'react';
import { Button } from '../../primitives/Button';
import { SettingsRowsRow } from './SettingsRows';

export interface SettingsListItemRowProps {
  readonly label: ReactNode;
  readonly description?: ReactNode;
  readonly control?: ReactNode;
  readonly onRemove?: () => void;
  readonly removeLabel?: string;
  readonly removeLabelledBy?: string;
  readonly removeDisabled?: boolean;
  readonly removeTestId?: string;
  readonly htmlFor?: string;
  readonly dataTestId?: string;
  readonly children?: ReactNode;
}

export function SettingsListItemRow({
  label,
  description,
  control,
  onRemove,
  removeLabel,
  removeLabelledBy,
  removeDisabled = false,
  removeTestId,
  htmlFor,
  dataTestId,
  children,
}: SettingsListItemRowProps): JSX.Element {
  const removeId = useId();
  const remove = onRemove ? (
    <Button
      id={removeLabelledBy === undefined ? undefined : removeId}
      size="compact"
      variant="secondary"
      aria-label={
        removeLabelledBy === undefined ? (removeLabel ?? 'Remove') : undefined
      }
      aria-labelledby={
        removeLabelledBy === undefined
          ? undefined
          : `${removeId} ${removeLabelledBy}`
      }
      disabled={removeDisabled}
      data-testid={removeTestId}
      onClick={onRemove}
    >
      Remove
    </Button>
  ) : null;
  return (
    <SettingsRowsRow
      label={label}
      description={description}
      htmlFor={htmlFor}
      dataTestId={dataTestId}
      control={
        control || remove ? (
          <>
            {control}
            {remove}
          </>
        ) : undefined
      }
    >
      {children}
    </SettingsRowsRow>
  );
}
