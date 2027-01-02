'use client';

import { createContext, useContext } from 'react';

export interface PanelHostState {
  readonly viewModeReady: boolean;
  readonly visible?: boolean;
  readonly onOpenSettingsTab?: (tab: 'scripts' | 'hooks') => void;
}

export const DEFAULT_PANEL_HOST_STATE: PanelHostState = {
  viewModeReady: true,
};

export const PanelHostContext = createContext<PanelHostState>(
  DEFAULT_PANEL_HOST_STATE,
);

export function usePanelHostState(): PanelHostState {
  return useContext(PanelHostContext);
}

const auxHostStates = new WeakMap<PanelHostState, PanelHostState>();

export function auxPanelHostState(hostState: PanelHostState): PanelHostState {
  if (hostState.visible !== false) return hostState;
  const cached = auxHostStates.get(hostState);
  if (cached !== undefined) return cached;
  const derived: PanelHostState = { ...hostState, visible: true };
  auxHostStates.set(hostState, derived);
  return derived;
}

export const PanelVisibilityContext = createContext<boolean>(true);

export function usePanelVisible(): boolean {
  return useContext(PanelVisibilityContext);
}

export interface PanelWorktreeSelection {
  readonly projectId: string;
  readonly worktreeId: string;
}

export const PanelWorktreeContext = createContext<
  PanelWorktreeSelection | null | undefined
>(undefined);

export function usePanelWorktreeSelection():
  | PanelWorktreeSelection
  | null
  | undefined {
  return useContext(PanelWorktreeContext);
}

export function worktreeSelectionFromPanelOwnerKey(
  ownerKey: string,
): PanelWorktreeSelection | null {
  const separator = ownerKey.indexOf('/');
  if (separator <= 0 || separator === ownerKey.length - 1) return null;
  return {
    projectId: ownerKey.slice(0, separator),
    worktreeId: ownerKey.slice(separator + 1),
  };
}

export interface PanelPlacement {
  readonly layoutKey: string;
  readonly groupId: string;
}

export const PanelPlacementContext = createContext<PanelPlacement | null>(null);

export function usePanelPlacement(): PanelPlacement | null {
  return useContext(PanelPlacementContext);
}
