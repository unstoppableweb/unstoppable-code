'use client';

import { createContext, useContext, type JSX, type ReactNode } from 'react';
import type { WebBrandRuntime } from '@canopy/protocol/brand';

export type ClientBrandRuntime = Pick<
  WebBrandRuntime,
  | 'assets'
  | 'cliName'
  | 'displayName'
  | 'id'
  | 'internalName'
  | 'serverDisplayName'
  | 'tools'
  | 'web'
>;

const BrandContext = createContext<ClientBrandRuntime | null>(null);

export interface BrandProviderProps {
  brand: ClientBrandRuntime;
  children: ReactNode;
}

export function BrandProvider({
  brand,
  children,
}: BrandProviderProps): JSX.Element {
  return (
    <BrandContext.Provider value={brand}>{children}</BrandContext.Provider>
  );
}

export function useBrand(): ClientBrandRuntime {
  const brand = useContext(BrandContext);
  if (!brand) {
    throw new Error(
      'useBrand() called outside of <BrandProvider>. Wrap the tree in BrandProvider in apps/web/src/app/layout.tsx.',
    );
  }
  return brand;
}

export function useBrandOptional(): ClientBrandRuntime | null {
  return useContext(BrandContext);
}
