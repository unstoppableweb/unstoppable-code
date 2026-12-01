'use client';

import { createContext, useContext, type JSX, type ReactNode } from 'react';

const ExternalAgentsNavContext = createContext(false);

export function ExternalAgentsNavProvider({
  enabled,
  children,
}: {
  readonly enabled: boolean;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <ExternalAgentsNavContext.Provider value={enabled}>
      {children}
    </ExternalAgentsNavContext.Provider>
  );
}

export function useExternalAgentsNavEnabled(): boolean {
  return useContext(ExternalAgentsNavContext);
}
