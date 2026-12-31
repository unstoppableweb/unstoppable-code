import { useId, type JSX } from 'react';
import { ComputerIcon } from '../icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';
import { Tooltip } from '../primitives/Tooltip';

export interface RowComputerMarkerProps {
  readonly computerName: string;
  readonly unavailableReason?: string;
  readonly testId?: string;
}

export function rowComputerMarkerLabel(
  computerName: string,
  unavailableReason?: string,
): string {
  return unavailableReason === undefined
    ? `On ${computerName}`
    : `On ${computerName}, ${unavailableReason}`;
}

export function RowComputerMarker({
  computerName,
  unavailableReason,
  testId,
}: RowComputerMarkerProps): JSX.Element {
  const labelId = useId();
  const label = rowComputerMarkerLabel(computerName, unavailableReason);
  return (
    <Tooltip label={<span className={REPLAY_BLOCK_CLASS}>{label}</span>}>
      <span
        role="img"
        aria-labelledby={labelId}
        tabIndex={0}
        data-testid={testId}
        className={`${REPLAY_BLOCK_CLASS} focus-ring inline-flex size-4 items-center justify-center rounded-sm outline-none fg-tertiary`}
      >
        <ComputerIcon size="sm" aria-hidden="true" />
        <span id={labelId} hidden>
          {label}
        </span>
      </span>
    </Tooltip>
  );
}
