'use client';

import { createContext, useContext, type JSX, type ReactNode } from 'react';

const LedgerFeedNavContext = createContext(false);

/** Whether the signed-in rail serves the Feed row (`canopy-ledger-enabled`). */
export function LedgerFeedNavProvider({
  enabled,
  children,
}: {
  readonly enabled: boolean;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <LedgerFeedNavContext.Provider value={enabled}>
      {children}
    </LedgerFeedNavContext.Provider>
  );
}

export function useLedgerFeedNavEnabled(): boolean {
  return useContext(LedgerFeedNavContext);
}
