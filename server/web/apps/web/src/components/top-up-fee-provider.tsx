'use client';

import { createContext, useContext, type JSX, type ReactNode } from 'react';
import { AI_CREDIT_TOP_UP_FEE_PERCENT } from '@/lib/billing/top-up-fee-default';

/**
 * React context that carries the effective AI-credit top-up service fee
 * (percent) resolved server-side in `layout.tsx` (from
 * `getAiCreditTopUpFeePercent()`). The value is delivered this way — rather than
 * as a `NEXT_PUBLIC_*` build-time inline — because the `apps/web` image is built
 * once per release and the fee is a per-env, non-secret Helm `extraEnv` value.
 * Client components read it via `useTopUpFeePercent()`.
 *
 * Server components MUST NOT read this context; they call
 * `getAiCreditTopUpFeePercent()` from `@/lib/billing/catalog` directly.
 *
 * The default is the static `AI_CREDIT_TOP_UP_FEE_PERCENT` fallback so a client
 * component rendered without a provider still shows a sane fee — mirroring
 * `StripePublishableKeyProvider`.
 */
const TopUpFeeContext = createContext<number>(AI_CREDIT_TOP_UP_FEE_PERCENT);

export interface TopUpFeeProviderProps {
  feePercent: number;
  children: ReactNode;
}

export function TopUpFeeProvider({
  feePercent,
  children,
}: TopUpFeeProviderProps): JSX.Element {
  return (
    <TopUpFeeContext.Provider value={feePercent}>
      {children}
    </TopUpFeeContext.Provider>
  );
}

/**
 * Read the effective AI-credit top-up service fee (percent) from context.
 * Returns the static `AI_CREDIT_TOP_UP_FEE_PERCENT` fallback when no provider is
 * present, so callers never render an undefined fee.
 */
export function useTopUpFeePercent(): number {
  return useContext(TopUpFeeContext);
}
