import type { JSX } from 'react';
import { ToggleSwitch } from '@canopy/ui-shared/components';

interface ToggleFieldProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  label: string;
}

export function ToggleField({
  checked,
  onChange,
  disabled,
  label,
}: ToggleFieldProps): JSX.Element {
  return (
    <ToggleSwitch
      checked={checked}
      onChange={onChange}
      disabled={disabled}
      label={label}
    />
  );
}
