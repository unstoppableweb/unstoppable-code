'use client';

import { useSyncExternalStore } from 'react';

function subscribe(): () => void {
  return () => {};
}

/**
 * Returns `false` during server render and the first client paint, then `true`
 * once mounted on the client. Use this to gate client-only content (e.g.
 * theme-dependent labels/icons) so server and client markup match on the first
 * paint and avoid hydration mismatches.
 */
export function useHasMounted(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  );
}
