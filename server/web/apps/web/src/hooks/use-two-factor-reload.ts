'use client';

import { useCallback, useLayoutEffect, useRef } from 'react';

function reloadPage(): void {
  window.location.reload();
}

export function useTwoFactorReload(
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
