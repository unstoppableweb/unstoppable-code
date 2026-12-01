'use client';

import { createContext, useContext, type JSX, type ReactNode } from 'react';

const BotsLabsContext = createContext(false);

/**
 * Whether the account's Bots Labs experiment is on (CAN-8318), resolved by
 * the protected layout. The Portal's Bots section and Bots list also need
 * the paired computer to list Bots.
 */
export function BotsLabsProvider({
  enabled,
  children,
}: {
  readonly enabled: boolean;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <BotsLabsContext.Provider value={enabled}>
      {children}
    </BotsLabsContext.Provider>
  );
}

export function useBotsLabsEnabled(): boolean {
  return useContext(BotsLabsContext);
}
