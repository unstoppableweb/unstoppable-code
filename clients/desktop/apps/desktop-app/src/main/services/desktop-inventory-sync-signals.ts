import type { DesktopInventoryKind } from '@canopy/protocol/desktop-inventory';

type Listener = (kinds: readonly DesktopInventoryKind[]) => void;

const listeners = new Set<Listener>();

export function subscribeDesktopInventoryChanges(
  listener: Listener,
): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

export function notifyDesktopInventoryChanged(
  kinds: readonly DesktopInventoryKind[],
): void {
  listeners.forEach((listener): void => {
    try {
      listener(kinds);
    } catch {}
  });
}
