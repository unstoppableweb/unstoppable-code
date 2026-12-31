'use client';

import { createContext, useContext, type JSX, type ReactNode } from 'react';
import type {
  CapabilityTileAction,
  CapabilityTileReceipt,
} from '@canopy/ui-shared/components';

export interface AgentArtifactTileHost {
  resolveAction: (receipt: CapabilityTileReceipt) => CapabilityTileAction;
}

const AgentArtifactTileHostContext =
  createContext<AgentArtifactTileHost | null>(null);

export function AgentArtifactTileHostProvider({
  host,
  children,
}: {
  host: AgentArtifactTileHost;
  children: ReactNode;
}): JSX.Element {
  return (
    <AgentArtifactTileHostContext.Provider value={host}>
      {children}
    </AgentArtifactTileHostContext.Provider>
  );
}

export function useAgentArtifactTileHost(): AgentArtifactTileHost | null {
  return useContext(AgentArtifactTileHostContext);
}
