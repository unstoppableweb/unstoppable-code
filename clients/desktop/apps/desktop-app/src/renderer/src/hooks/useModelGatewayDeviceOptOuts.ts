import { useEffect, useState } from 'react';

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
