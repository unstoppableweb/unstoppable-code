import { useCallback, useState } from 'react';

export function useProviderConnectorSelection(
  scope: string,
): readonly [string | null, (displayName: string | null) => void] {
  const [selection, setSelection] = useState<{
    readonly scope: string;
    readonly displayName: string;
  } | null>(null);
  if (selection !== null && selection.scope !== scope) setSelection(null);
  const select = useCallback(
    (displayName: string | null): void => {
      setSelection(displayName === null ? null : { scope, displayName });
    },
    [scope],
  );
  return [selection?.scope === scope ? selection.displayName : null, select];
}
