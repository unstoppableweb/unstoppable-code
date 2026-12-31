'use client';

import { createContext, useContext } from 'react';

export interface FormFieldDescription {
  readonly controlId: string | undefined;
  readonly labelId: string;
  readonly describedBy: string | undefined;
}

export const FormFieldContext = createContext<FormFieldDescription | null>(
  null,
);

export function useInFormField(): boolean {
  return useContext(FormFieldContext) !== null;
}

export function useFormFieldDescribedBy(
  id: string | undefined,
  describedBy: string | undefined,
): string | undefined {
  const field = useContext(FormFieldContext);
  if (
    field?.describedBy === undefined ||
    (field.controlId !== undefined && id !== field.controlId)
  ) {
    return describedBy;
  }
  const ids = (describedBy ?? '').split(/\s+/).filter(Boolean);
  for (const added of field.describedBy.split(' ')) {
    if (!ids.includes(added)) ids.push(added);
  }
  return ids.join(' ');
}

export function useFormFieldLabelledBy(
  id: string | undefined,
  ariaLabel: string | undefined,
  ariaLabelledBy: string | undefined,
): string | undefined {
  const field = useContext(FormFieldContext);
  if (
    field === null ||
    ariaLabelledBy !== undefined ||
    ariaLabel !== undefined ||
    (id !== undefined && id === field.controlId)
  ) {
    return ariaLabelledBy;
  }
  return field.labelId;
}
