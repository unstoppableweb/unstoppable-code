import type { JSX } from 'react';
import { SegmentedControl } from '../../primitives/SegmentedControl';

export interface DiffToggleProps<Value extends string> {
  value: Value;
  onChange: (next: Value) => void;
  options: ReadonlyArray<{ value: Value; label: string }>;
  label: string;
  dataTestId?: string;
}

export function DiffToggle<Value extends string>({
  value,
  onChange,
  options,
  label,
  dataTestId,
}: DiffToggleProps<Value>): JSX.Element {
  return (
    <SegmentedControl
      value={value}
      onChange={onChange}
      label={label}
      width="content"
      dataTestId={dataTestId}
      options={options.map((option) => ({
        value: option.value,
        label: option.label,
        ...(dataTestId ? { dataTestId: `${dataTestId}-${option.value}` } : {}),
      }))}
    />
  );
}
