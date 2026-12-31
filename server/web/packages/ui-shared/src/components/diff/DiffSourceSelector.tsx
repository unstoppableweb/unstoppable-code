import type { JSX } from 'react';
import { SegmentedControl } from '../../primitives/SegmentedControl';

export type DiffSource = 'uncommitted' | 'committed' | 'combined';

export interface DiffSourceSelectorOption {
  value: DiffSource;
  label: string;
}

export interface DiffSourceSelectorProps {
  value: DiffSource;
  onChange: (next: DiffSource) => void;
  options?: DiffSourceSelectorOption[];
  dataTestId?: string;
}

const DEFAULT_OPTIONS: DiffSourceSelectorOption[] = [
  { value: 'uncommitted', label: 'Uncommitted' },
  { value: 'committed', label: 'Committed' },
  { value: 'combined', label: 'Combined' },
];

export function DiffSourceSelector({
  value,
  onChange,
  options,
  dataTestId,
}: DiffSourceSelectorProps): JSX.Element {
  const resolved = options ?? DEFAULT_OPTIONS;
  return (
    <SegmentedControl
      value={value}
      onChange={onChange}
      label="Diff source"
      width="content"
      dataTestId={dataTestId}
      options={resolved.map((opt) => ({
        value: opt.value,
        label: opt.label,
        ...(dataTestId ? { dataTestId: `${dataTestId}-${opt.value}` } : {}),
      }))}
    />
  );
}
