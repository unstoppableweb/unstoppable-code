'use client';

import { createContext, useContext, type JSX, type ReactNode } from 'react';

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

export function useStripePublishableKey(): string | null {
  return useContext(StripePublishableKeyContext);
}
