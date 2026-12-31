import type { JSX } from 'react';
import { Select } from '@canopy/ui-shared/components';

export interface SelectFieldChange {
  readonly target: { readonly value: string };
}

interface SelectFieldProps {
  options: readonly { value: string; label: string }[];
  value: string;
  onChange: (event: SelectFieldChange) => void;
  placeholder?: string;
  disabled?: boolean;
  id?: string;
  'aria-label'?: string;
  'data-testid'?: string;
  className?: string;
}

export function SelectField({
  options,
  value,
  onChange,
  placeholder,
  disabled,
  id,
  'aria-label': ariaLabel,
  'data-testid': dataTestId,
  className,
}: SelectFieldProps): JSX.Element {
  const items =
    placeholder === undefined
      ? options
      : [{ value: '', label: placeholder }, ...options];
  const select = (
    <Select
      id={id}
      aria-label={ariaLabel}
      data-testid={dataTestId}
      options={items}
      value={value}
      placeholder={placeholder}
      disabled={disabled}
      onValueChange={(next) => onChange({ target: { value: next } })}
    />
  );
  return className ? <div className={className}>{select}</div> : select;
}
