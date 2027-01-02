import type { JSX, ReactNode } from 'react';
import { ChoiceField } from '@canopy/ui-shared/components';

interface ShareCheckboxProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  children: ReactNode;
  disabled?: boolean;
  testId?: string;
  inputTestId?: string;
}

export function ShareCheckbox({
  checked,
  onChange,
  children,
  disabled,
  testId,
  inputTestId,
}: ShareCheckboxProps): JSX.Element {
  return (
    <div data-testid={testId}>
      <ChoiceField
        label={children}
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
        disabled={disabled}
        data-testid={inputTestId}
      />
    </div>
  );
}
