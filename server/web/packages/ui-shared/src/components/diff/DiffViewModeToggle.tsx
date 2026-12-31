import type { JSX } from 'react';
import { DiffToggle } from './DiffToggle';

export type DiffViewMode = 'unified' | 'split';

export interface DiffViewModeToggleProps {
  value: DiffViewMode;
  onChange: (next: DiffViewMode) => void;
  dataTestId?: string;
}

const MODES: { value: DiffViewMode; label: string }[] = [
  { value: 'unified', label: 'Unified' },
  { value: 'split', label: 'Split' },
];

export function DiffViewModeToggle({
  value,
  onChange,
  dataTestId,
}: DiffViewModeToggleProps): JSX.Element {
  return (
    <DiffToggle
      value={value}
      onChange={onChange}
      options={MODES}
      label="Diff layout"
      dataTestId={dataTestId}
    />
  );
}
