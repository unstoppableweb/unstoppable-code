import type { InitiatedWorkClientPresence } from '@canopy/core-runtime/node/initiated-work';
import { app, type BrowserWindow } from 'electron';

export function hookClientPresence(
  getWindow: () => BrowserWindow | null,
): InitiatedWorkClientPresence {
  const attached = (): boolean => {
    const window = getWindow();
    return window !== null && !window.isDestroyed();
  };
  return {
    attached,
    whenAttached: (signal) =>
      new Promise<void>((resolve) => {
        const stop = (): void => {
          app.removeListener('browser-window-created', onCreated);
          signal.removeEventListener('abort', stop);
          resolve();
        };
        const onCreated = (): void => {
          queueMicrotask(() => {
            if (attached()) stop();
          });
        };
        if (attached() || signal.aborted) {
          resolve();
          return;
        }
        app.on('browser-window-created', onCreated);
        signal.addEventListener('abort', stop, { once: true });
      }),
  };
}
