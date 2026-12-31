'use client';

import { createContext, useContext } from 'react';

export type FieldButtonNest = 'field' | 'field-md' | 'field-lg' | 'header';

const FieldButtonNestContext = createContext<FieldButtonNest>('field');

export const FieldButtonNestProvider = FieldButtonNestContext.Provider;

export function useFieldButtonNest(): FieldButtonNest {
  return useContext(FieldButtonNestContext);
}
