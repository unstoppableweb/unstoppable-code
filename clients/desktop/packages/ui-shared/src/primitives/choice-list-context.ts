'use client';

import { createContext } from 'react';

export interface ChoiceListContextValue {
  readonly radioName: string | undefined;
}

export const ChoiceListContext = createContext<ChoiceListContextValue | null>(
  null,
);
