'use client';

import { createContext, useContext, type JSX, type ReactNode } from 'react';
import type {
  ClaudeModPluginDetailsTarget,
  ClaudeModsChatContext,
} from '@canopy/protocol/claude-mods';

export interface ClaudeModsSkippedHost {
  readonly context?: ClaudeModsChatContext;
  readonly onOpenDetails?: (details: ClaudeModPluginDetailsTarget) => void;
}

const ClaudeModsSkippedHostContext =
  createContext<ClaudeModsSkippedHost | null>(null);

export function ClaudeModsSkippedHostProvider({
  value,
  children,
}: {
  readonly value: ClaudeModsSkippedHost | null;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <ClaudeModsSkippedHostContext.Provider value={value}>
      {children}
    </ClaudeModsSkippedHostContext.Provider>
  );
}

export function useClaudeModsSkippedHost(): ClaudeModsSkippedHost | null {
  return useContext(ClaudeModsSkippedHostContext);
}
