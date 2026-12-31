import type { JSX } from 'react';
import { StatusLabel } from '../primitives/StatusLabel';
import { CheckIcon } from '../icons/AppIcons';
import { LoadingSpinner } from '../primitives/LoadingSpinner';

export type SettingsSaveState = 'idle' | 'saving' | 'saved' | 'error';

export interface SettingsSaveStatusProps {
  readonly state: SettingsSaveState;
  readonly idleLabel?: string | null;
  readonly errorLabel?: string;
  readonly dataTestId?: string;
}

export function SettingsSaveStatus({
  state,
  idleLabel = 'Changes save automatically',
  errorLabel = 'Couldn’t save',
  dataTestId = 'settings-save-status',
}: SettingsSaveStatusProps): JSX.Element | null {
  if (state === 'idle' && idleLabel === null) return null;
  return (
    <span
      role="status"
      aria-live="polite"
      data-testid={dataTestId}
      data-state={state}
      className={`inline-flex h-6 shrink-0 items-center gap-1.5 whitespace-nowrap text-xs transition-colors ${
        state === 'idle' ? 'fg-tertiary' : 'fg-secondary'
      }`}
    >
      {state === 'saving' ? (
        <>
          <LoadingSpinner tone="secondary" decorative />
          Saving…
        </>
      ) : state === 'saved' ? (
        <>
          <CheckIcon size="sm" aria-hidden={true} className="fg-success" />
          Saved
        </>
      ) : state === 'error' ? (
        <StatusLabel>{errorLabel}</StatusLabel>
      ) : (
        idleLabel
      )}
    </span>
  );
}
