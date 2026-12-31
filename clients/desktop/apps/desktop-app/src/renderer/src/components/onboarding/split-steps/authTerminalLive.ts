import { useSyncExternalStore } from 'react';
import type { AuthTerminalProvider } from '@canopy/desktop-shared/types';

const live = new Map<AuthTerminalProvider, number>();
const listeners = new Set<() => void>();

export function changeAuthTerminalLive(
  provider: AuthTerminalProvider,
  by: 1 | -1,
): void {
  const next = (live.get(provider) ?? 0) + by;
  if (next > 0) live.set(provider, next);
  else live.delete(provider);
  for (const listener of listeners) listener();
}

function subscribeLive(listener: () => void): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

export function useAuthTerminalLive(provider: AuthTerminalProvider): boolean {
  return useSyncExternalStore(subscribeLive, () => live.has(provider));
}
