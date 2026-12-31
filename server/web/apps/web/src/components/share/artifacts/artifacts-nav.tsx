'use client';

import { createContext, useContext, type JSX, type ReactNode } from 'react';

const ArtifactsNavContext = createContext(false);

export function ArtifactsNavProvider({
  enabled,
  children,
}: {
  readonly enabled: boolean;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <ArtifactsNavContext.Provider value={enabled}>
      {children}
    </ArtifactsNavContext.Provider>
  );
}

export function useArtifactsNavEnabled(): boolean {
  return useContext(ArtifactsNavContext);
}
