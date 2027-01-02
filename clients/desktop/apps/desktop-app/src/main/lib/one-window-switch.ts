import { resolveOneWindowEnabled } from '@canopy/desktop-shared/lib/one-window';
import { logMainProcessWarn } from './main-process-logging';

let enabled = false;
const listeners = new Set<(enabled: boolean) => void>();

export function isOneWindowEnabled(): boolean {
  return enabled;
}

export function applyOneWindowChoice(
  choice: boolean | undefined,
  unconfirmed: boolean,
): void {
  const next = !unconfirmed && resolveOneWindowEnabled(choice);
  if (next === enabled) return;
  enabled = next;
  for (const listener of Array.from(listeners)) {
    try {
      listener(next);
    } catch (error) {
      logMainProcessWarn('[one-window] change listener failed', error);
    }
  }
}

export function onOneWindowEnabledChanged(
  listener: (enabled: boolean) => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
