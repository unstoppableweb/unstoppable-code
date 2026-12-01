'use client';

import { createContext, useContext, type JSX, type ReactNode } from 'react';
import type { WebBrandRuntime } from '@canopy/protocol/brand';

export type ClientBrandRuntime = Pick<
  WebBrandRuntime,
  | 'assets'
  // Names commands the person runs on their own computer (CAN-7061).
  | 'cliName'
  | 'displayName'
  | 'id'
  | 'internalName'
  | 'serverDisplayName'
  | 'tools'
  | 'web'
>;

/**
 * React context that carries the client-safe active brand projection resolved from the
 * incoming request `host` header. The root `layout.tsx` resolves the brand
 * server-side and wraps `<body>` with this provider so client components can
 * read brand display/text values without re-resolving from the host.
 *
 * Server components MUST NOT read this context; they call
 * `getBrandForCurrentRequest()` from `@/lib/brand` directly.
 */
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

/**
 * Read the active brand from context. Throws when called outside of a
 * `BrandProvider` so misuse is caught loudly rather than silently swapping
 * back to a default.
 */
export function useBrand(): ClientBrandRuntime {
  const brand = useContext(BrandContext);
  if (!brand) {
    throw new Error(
      'useBrand() called outside of <BrandProvider>. Wrap the tree in BrandProvider in apps/web/src/app/layout.tsx.',
    );
  }
  return brand;
}

/** Soft variant that returns null when no provider is present. */
export function useBrandOptional(): ClientBrandRuntime | null {
  return useContext(BrandContext);
}
