import type { JSX } from 'react';
import { Chip } from '../primitives/Chip';
import { Tooltip } from '../primitives/Tooltip';

export interface StartingPointChipProps {
  name: string;
  description: string;
  selected: boolean;
  disabled?: boolean;
  onToggle: () => void;
  'data-testid'?: string;
}

const TOOLTIP_CLASS = 'max-w-64 whitespace-normal';

export function StartingPointChip({
  name,
  description,
  selected,
  disabled = false,
  onToggle,
  'data-testid': testId,
}: StartingPointChipProps): JSX.Element {
  return (
    <Tooltip
      label={description}
      disabled={description === ''}
      delay="long"
      allowShrink
      className="max-w-full"
      contentClassName={TOOLTIP_CLASS}
    >
      <Chip
        onClick={onToggle}
        selected={selected}
        disabled={disabled}
        actionTestId={testId}
      >
        {name}
      </Chip>
    </Tooltip>
  );
}
