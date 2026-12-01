'use client';

import { createContext, useContext, type JSX, type ReactNode } from 'react';

/**
 * React context that carries the Stripe *publishable* key resolved server-side
 * in `layout.tsx` (from `getStripeConfig()`). The publishable key is delivered
 * this way — rather than as a `NEXT_PUBLIC_*` build-time inline — because the
 * `apps/web` image is built once per release. Client components read it via
 * `useStripePublishableKey()`.
 *
 * Server components MUST NOT read this context; they call `getStripeConfig()`
 * from `@/lib/billing/config` directly.
 *
 * The value is `null` when Stripe is unconfigured, so billing surfaces are
 * simply absent (never throwing) — mirroring `useBrandOptional()`.
 */
const StripePublishableKeyContext = createContext<string | null>(null);

export interface StripePublishableKeyProviderProps {
  publishableKey: string | null;
  children: ReactNode;
}

export function StripePublishableKeyProvider({
  publishableKey,
  children,
}: StripePublishableKeyProviderProps): JSX.Element {
  return (
    <StripePublishableKeyContext.Provider value={publishableKey}>
      {children}
    </StripePublishableKeyContext.Provider>
  );
}

/**
 * Read the Stripe publishable key from context. Returns `null` when no provider
 * is present or when Stripe is unconfigured — billing may legitimately be off,
 * so this does not throw. Modeled on `useBrandOptional()`.
 */
export function useStripePublishableKey(): string | null {
  return useContext(StripePublishableKeyContext);
}
