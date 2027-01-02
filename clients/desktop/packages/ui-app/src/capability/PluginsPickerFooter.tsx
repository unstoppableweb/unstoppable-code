import type { JSX, ReactNode } from 'react';
import { Button } from '@canopy/ui-shared/components';

export const PLUGINS_PICKER_SAVE_ERROR = "Couldn't save plugins. Try again.";

export const PLUGINS_PICKER_CHANGED_NOTICE =
  'The plugins changed while you were choosing. Check the list and save again.';

export class PluginsPickerDefaultsChangedError extends Error {
  constructor() {
    super(PLUGINS_PICKER_CHANGED_NOTICE);
    this.name = 'PluginsPickerDefaultsChangedError';
  }
}

export class PluginsPickerSaveRefusedError extends Error {
  constructor(public readonly reason: string) {
    super(reason);
    this.name = 'PluginsPickerSaveRefusedError';
  }
}

export interface PluginsPickerFooterProps {
  saving: boolean;
  disabled?: boolean;
  onCancel: () => void;
  onSave: () => void;
  saveTestId?: string;
  children?: ReactNode;
}

export function PluginsPickerFooter({
  saving,
  disabled = false,
  onCancel,
  onSave,
  saveTestId,
  children,
}: PluginsPickerFooterProps): JSX.Element {
  return (
    <>
      {children != null && children !== false && (
        <div className="mr-auto min-w-0">{children}</div>
      )}
      <Button
        variant="secondary"
        size="compact"
        onClick={onCancel}
        disabled={saving}
      >
        Cancel
      </Button>
      <Button
        variant="primary"
        size="compact"
        onClick={onSave}
        loading={saving}
        loadingLabel="Saving…"
        disabled={disabled}
        data-testid={saveTestId}
      >
        Save
      </Button>
    </>
  );
}
