'use client';

import { useCallback, useLayoutEffect, useRef } from 'react';

function reloadPage(): void {
  window.location.reload();
}

/**
 * Reloads the page when a server action answers that the viewer's two-factor
 * proof is pending (CAN-10454), so the protected route asks them to verify.
 * Only while the caller is still mounted: an answer that lands after the view
 * was left must not reload whatever page the viewer moved on to. The guard
 * clears in a layout cleanup, which runs as the next route commits; a passive
 * cleanup runs later, so an answer landing in between would still reload the
 * new page.
 */
export function useTwoFactorReload(
  /** Navigation seam for tests (jsdom cannot stub window.location). */
  reload: () => void = reloadPage,
): () => void {
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return useCallback(() => {
    if (mounted.current) reload();
  }, [reload]);
}
