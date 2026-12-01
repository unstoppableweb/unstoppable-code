import { useSyncExternalStore } from 'react';
import type { AuthTerminalProvider } from '@canopy/desktop-shared/types';

/**
 * Terminals not yet stopped, by provider: from mount until their session is
 * stopped, including a start still on its way when the row closed. Main has
 * one sign-in terminal, so a row keeps the agents step's sign-in slot until
 * its own terminal is gone (`useAuthTerminalLive`).
 */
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

/** Whether a sign-in terminal for `provider` is running or still stopping. */
export function useAuthTerminalLive(provider: AuthTerminalProvider): boolean {
  return useSyncExternalStore(subscribeLive, () => live.has(provider));
}
