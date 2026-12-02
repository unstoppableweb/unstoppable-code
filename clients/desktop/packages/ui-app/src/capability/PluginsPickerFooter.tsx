import type { JSX, ReactNode } from 'react';
import { Button } from '@canopy/ui-shared/components';

/** The plugins picker's save failure, shown in the dialog body. */
export const PLUGINS_PICKER_SAVE_ERROR = "Couldn't save plugins. Try again.";

export interface PluginsPickerFooterProps {
  /** A save is running: Save shows a spinner and "Saving…", Cancel is disabled. */
  saving: boolean;
  /** Disables Save only, such as when nothing changed. */
  disabled?: boolean;
  onCancel: () => void;
  onSave: () => void;
  saveTestId?: string;
  /** Start-aligned controls, such as the deferred tools switch. */
  children?: ReactNode;
}

/**
 * The plugins picker's `DialogModal` footer on desktop and web: optional
 * controls at the start, then Cancel and Save.
 */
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
        // min-w-0 lets the start controls truncate on a narrow screen
        // instead of pushing Save past the dialog's edge.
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
        // `loading` keeps focus on Save and its width steady while it runs.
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
