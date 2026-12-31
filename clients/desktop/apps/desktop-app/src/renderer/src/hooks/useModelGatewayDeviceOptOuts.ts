import { useEffect, useState } from 'react';

/**
 * Personal AI gateways this computer opts out of (CAN-7644), re-read when
 * main reports a change. `null` until the first read succeeds. A failed read
 * (the background service is unavailable) keeps the last value read, so the
 * toggle never shows an opt-out as "on".
 */
export function useModelGatewayDeviceOptOuts(): ReadonlySet<string> | null {
  const [optOuts, setOptOuts] = useState<ReadonlySet<string> | null>(null);
  const [changes, setChanges] = useState(0);
  useEffect(
    () =>
      window.api.modelGatewayDeviceUse.onChanged(() =>
        setChanges((count) => count + 1),
      ),
    [],
  );
  useEffect(() => {
    let cancelled = false;
    void window.api.modelGatewayDeviceUse.read().then(
      (ids) => {
        if (!cancelled) setOptOuts(new Set(ids));
      },
      () => undefined,
    );
    return (): void => {
      cancelled = true;
    };
  }, [changes]);
  return optOuts;
}
