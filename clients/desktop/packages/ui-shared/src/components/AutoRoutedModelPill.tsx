import type { JSX } from 'react';
import { Tooltip } from '../primitives/Tooltip';

export interface AutoRoutedModelPillProps {
  label: string;
}

export function AutoRoutedModelPill({
  label,
}: AutoRoutedModelPillProps): JSX.Element {
  return (
    <Tooltip label="Picked by model routing">
      <span data-testid="turn-auto-model" className="pl-1 text-s fg-secondary">
        {label}
      </span>
    </Tooltip>
  );
}
