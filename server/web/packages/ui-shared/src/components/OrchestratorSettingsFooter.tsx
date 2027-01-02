import type { JSX } from 'react';
import { Button } from '../primitives/Button';

export function OrchestratorSettingsFooter({
  disabled,
  busy = false,
  label,
  onSave,
  onCancel,
  cancelTestId,
  testId,
  form,
}: {
  disabled: boolean;
  busy?: boolean;
  label: string;
  onSave: () => void;
  onCancel: () => void;
  cancelTestId: string;
  testId: string;
  form?: string;
}): JSX.Element {
  return (
    <>
      <Button
        variant="secondary"
        size="compact"
        disabled={busy}
        onClick={onCancel}
        data-testid={cancelTestId}
      >
        Cancel
      </Button>
      <Button
        variant="primary"
        size="compact"
        loading={busy}
        loadingLabel="Saving…"
        loadingSpinnerOnly
        disabled={disabled && !busy}
        type={form === undefined ? 'button' : 'submit'}
        form={form}
        onClick={form === undefined ? onSave : undefined}
        data-testid={testId}
      >
        {label}
      </Button>
    </>
  );
}
