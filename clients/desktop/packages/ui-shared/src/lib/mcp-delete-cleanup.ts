'use client';

import { useSyncExternalStore } from 'react';

export interface McpDeleteCleanupIncomplete {
  readonly serverId: string;
  readonly serverName: string;
}

let pendingCleanups: readonly McpDeleteCleanupIncomplete[] = [];
const pendingListeners = new Set<() => void>();
const repairSurfaces = new Set<symbol>();

function setPendingCleanups(next: readonly McpDeleteCleanupIncomplete[]): void {
  pendingCleanups = next;
  for (const listener of pendingListeners) listener();
}

function addPendingCleanup(detail: McpDeleteCleanupIncomplete): void {
  setPendingCleanups([
    ...pendingCleanups.filter((entry) => entry.serverId !== detail.serverId),
    detail,
  ]);
}

function clearPendingCleanup(serverId: string): void {
  if (pendingCleanups.some((entry) => entry.serverId === serverId))
    setPendingCleanups(
      pendingCleanups.filter((entry) => entry.serverId !== serverId),
    );
}

function subscribePendingCleanup(listener: () => void): () => void {
  pendingListeners.add(listener);
  return (): void => {
    pendingListeners.delete(listener);
  };
}

const readPendingCleanups = (): readonly McpDeleteCleanupIncomplete[] =>
  pendingCleanups;
const noPendingCleanups: readonly McpDeleteCleanupIncomplete[] = [];
const readNoPendingCleanups = (): readonly McpDeleteCleanupIncomplete[] =>
  noPendingCleanups;

export function usePendingMcpDeleteCleanups(): readonly McpDeleteCleanupIncomplete[] {
  return useSyncExternalStore(
    subscribePendingCleanup,
    readPendingCleanups,
    readNoPendingCleanups,
  );
}

export function dismissMcpDeleteCleanup(serverId: string): void {
  clearPendingCleanup(serverId);
}

export function captureMcpDeleteCleanupReporter():
  | ((detail: McpDeleteCleanupIncomplete) => void)
  | undefined {
  return repairSurfaces.size > 0 ? addPendingCleanup : undefined;
}

export function registerMcpDeleteCleanupSurface(): () => void {
  const surface = Symbol();
  repairSurfaces.add(surface);
  return (): void => {
    repairSurfaces.delete(surface);
  };
}

export function reportMcpDeleteCleanupComplete(serverId: string): void {
  clearPendingCleanup(serverId);
}
