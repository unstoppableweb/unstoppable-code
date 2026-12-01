'use client';

import { createContext, useContext, type JSX, type ReactNode } from 'react';

const ArtifactsNavContext = createContext(false);

/**
 * Whether the signed-in rail serves the Artifacts row (`/portal/artifacts`,
 * CAN-8227): `canopy-shared-artifacts` is on for the account. The page and
 * the operations route check the same flag themselves.
 */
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
