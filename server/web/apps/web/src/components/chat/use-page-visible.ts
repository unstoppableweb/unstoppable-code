'use client';

import { useSyncExternalStore } from 'react';

function subscribeVisibility(onChange: () => void): () => void {
  document.addEventListener('visibilitychange', onChange);
  return (): void => document.removeEventListener('visibilitychange', onChange);
}

/**
 * Whether the page is on screen. A repository project's setup is read only
 * while this is true (REG-3021), so a hidden tab never polls; the server
 * snapshot is "visible" because nothing is read before hydration.
 */
export function usePageVisible(): boolean {
  return useSyncExternalStore(
    subscribeVisibility,
    () => document.visibilityState !== 'hidden',
    () => true,
  );
}
