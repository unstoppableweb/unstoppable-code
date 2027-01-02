import { startTransition, useEffect, useState } from 'react';

const HIDDEN_RAIL_MOUNT_TIMEOUT_MS = 2000;

function whenIdle(run: () => void): () => void {
  if (typeof window.requestIdleCallback === 'function') {
    const idle = window.requestIdleCallback(run, {
      timeout: HIDDEN_RAIL_MOUNT_TIMEOUT_MS,
    });
    return (): void => window.cancelIdleCallback(idle);
  }
  const timer = window.setTimeout(run, 0);
  return (): void => window.clearTimeout(timer);
}

export function useHiddenRailContentMounted(
  shown: boolean,
  railKey: string | null,
): boolean {
  const [mountedKey, setMountedKey] = useState<string | null>(
    shown ? railKey : null,
  );
  if (shown && mountedKey !== railKey) setMountedKey(railKey);
  const mounted = shown || railKey === null || mountedKey === railKey;
  useEffect(() => {
    if (mounted) return undefined;
    return whenIdle(() => {
      startTransition(() => setMountedKey(railKey));
    });
  }, [mounted, railKey]);
  return mounted;
}
