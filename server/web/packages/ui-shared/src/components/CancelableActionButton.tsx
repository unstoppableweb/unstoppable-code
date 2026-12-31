import { ControlButton } from '../primitives/Button';
import type { JSX } from 'react';
import { CloseMediumIcon } from '../icons/AppIcons';
import type { SpinnerTone } from '../primitives/spinner-tone';
import { ThinkingSpinner } from '../primitives/ThinkingSpinner';
import { Tooltip } from '../primitives/Tooltip';
import type { CancelActionButtonTone } from '../primitives/control-button-shared';
export type { CancelActionButtonTone } from '../primitives/control-button-shared';

export interface RunningActionIconProps {
  cancellationRequested: boolean;
  spinnerTone: SpinnerTone;
}

export function RunningActionSpinnerSlot({
  cancellationRequested,
  spinnerTone,
}: RunningActionIconProps): JSX.Element {
  return (
    <span className="inline-flex h-3 w-4 shrink-0 items-center justify-center pr-1">
      <ThinkingSpinner
        tone={spinnerTone}
        quiet
        className={cancellationRequested ? '' : 'group-hover/gitaction:hidden'}
      />
    </span>
  );
}

export interface CancelActionButtonProps {
  onCancel: () => void;
  label: string;
  tone?: CancelActionButtonTone;
}

export function CancelActionButton({
  onCancel,
  label,
  tone = 'accent',
}: CancelActionButtonProps): JSX.Element {
  return (
    <span className="absolute left-0.5 top-0.5 hidden group-hover/gitaction:block">
      <Tooltip label={label}>
        <ControlButton
          type="button"
          onClick={onCancel}
          aria-label={label}
          data-testid="pr-status-bar-cancel-git-action"
          presentation="cancel-action"
          appearance={{ tone }}
        >
          <CloseMediumIcon />
        </ControlButton>
      </Tooltip>
    </span>
  );
}

export { RunningActionSpinnerSlot as RunningActionIcon };
