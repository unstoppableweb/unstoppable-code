'use client';

import { createContext, type JSX, type ReactNode } from 'react';
import type { LayoutTier } from '../lib/layout-tier';

export const LayoutTierContext = createContext<LayoutTier | null>(null);

export interface LayoutTierProviderProps {
  readonly tier?: LayoutTier;
  readonly children: ReactNode;
}

export function LayoutTierProvider({
  tier,
  children,
}: LayoutTierProviderProps): JSX.Element {
  return (
    <LayoutTierContext.Provider value={tier ?? null}>
      {children}
    </LayoutTierContext.Provider>
  );
}
