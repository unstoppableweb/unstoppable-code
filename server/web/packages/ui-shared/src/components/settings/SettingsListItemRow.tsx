import type { JSX, ReactNode } from 'react';
import { Button } from '../../primitives/Button';
import { SettingsRowsRow } from './SettingsRows';

/**
 * One item of a Settings list that people add to (a custom rule, a pattern,
 * a search engine): its name and a quiet line under it, any control of its
 * own (a switch), and a quiet Remove button last. An item's editor, when it
 * has one, opens under the row in `children`.
 */
export interface SettingsListItemRowProps {
  readonly label: ReactNode;
  readonly description?: ReactNode;
  /** The item's own control, such as its switch, before the remove button. */
  readonly control?: ReactNode;
  /** Removes the item. Without it the row has no remove button. */
  readonly onRemove?: () => void;
  /** Names the remove button, such as "Remove docs/plans/*.md". */
  readonly removeLabel?: string;
  readonly removeDisabled?: boolean;
  readonly removeTestId?: string;
  /** Id of the control the label names, so clicking the label activates it. */
  readonly htmlFor?: string;
  readonly dataTestId?: string;
  /** The item's editor or status, under its line. */
  readonly children?: ReactNode;
}

export function SettingsListItemRow({
  label,
  description,
  control,
  onRemove,
  removeLabel,
  removeDisabled = false,
  removeTestId,
  htmlFor,
  dataTestId,
  children,
}: SettingsListItemRowProps): JSX.Element {
  const remove = onRemove ? (
    // The word, not an X: an X reads as "close" (design decision,
    // 2026-11-25). The full name stays for assistive technology.
    <Button
      size="compact"
      variant="secondary"
      aria-label={removeLabel ?? 'Remove'}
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
