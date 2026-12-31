import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DirectControlClient } from '@/lib/remote-control-direct/client';

const RECHECK_INTERVAL_MS = 5_000;

export function useFilesOnlyRecheck({
  client,
  deviceId,
  epoch,
  nothingToOpen,
}: {
  readonly client: DirectControlClient | null;
  readonly deviceId: string | null;
  readonly epoch: number;
  readonly nothingToOpen: boolean;
}): { readonly failed: boolean; readonly ask: () => void } {
  const target = useMemo(
    () => ({ client, deviceId, epoch }),
    [client, deviceId, epoch],
  );
  const [failure, setFailure] = useState<typeof target | null>(null);
  const last = useRef({ at: Number.NEGATIVE_INFINITY, target, running: false });
  const failed = nothingToOpen && failure === target;
  const ask = useCallback((): void => {
    const running = last.current.running && last.current.target === target;
    if (client === null || deviceId === null || running) return;
    const request = { at: performance.now(), target, running: true };
    last.current = request;
    const settle = (next: typeof failure): void => {
      request.running = false;
      if (last.current === request) setFailure(next);
    };
    void client.connect(deviceId, true).then(
      () => settle(null),
      () => settle(target),
    );
  }, [client, deviceId, target]);
  useEffect(() => {
    if (!nothingToOpen || failed) return undefined;
    const onReturn = (): void => {
      if (document.visibilityState !== 'visible') return;
      if (performance.now() - last.current.at >= RECHECK_INTERVAL_MS) ask();
    };
    document.addEventListener('visibilitychange', onReturn);
    window.addEventListener('focus', onReturn);
    return (): void => {
      document.removeEventListener('visibilitychange', onReturn);
      window.removeEventListener('focus', onReturn);
    };
  }, [nothingToOpen, failed, ask]);
  return { failed, ask };
}
