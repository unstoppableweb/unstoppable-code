import type { JSX, ReactNode } from 'react';
import { FormField as SharedFormField } from '@canopy/ui-shared/components';

interface FormFieldProps {
  label: string;
  htmlFor?: string;
  hint?: string;
  error?: ReactNode;
  trailingAction?: ReactNode;
  children: ReactNode;
}

export function FormField({
  label,
  htmlFor,
  hint,
  error,
  trailingAction,
  children,
}: FormFieldProps): JSX.Element {
  return (
    <SharedFormField
      id={htmlFor}
      label={label}
      description={hint}
      error={error}
      trailingAction={trailingAction}
    >
      {() => <div>{children}</div>}
    </SharedFormField>
  );
}
