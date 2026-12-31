'use client';

import { createContext, useContext, type JSX, type ReactNode } from 'react';

const BotsLabsContext = createContext(false);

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
