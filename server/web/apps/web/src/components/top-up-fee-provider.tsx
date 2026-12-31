'use client';

import { createContext, useContext, type JSX, type ReactNode } from 'react';
import { AI_CREDIT_TOP_UP_FEE_PERCENT } from '@/lib/billing/top-up-fee-default';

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

export function useTopUpFeePercent(): number {
  return useContext(TopUpFeeContext);
}
