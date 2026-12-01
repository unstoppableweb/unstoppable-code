import { useCallback, useState } from 'react';

/**
 * The provider connector a Marketplace row opened (CAN-7857), held for the
 * viewer and desktop whose synced inventory it was read from. The connector
 * lives in that desktop's provider accounts and is found by display name, so
 * once the scope changes (another viewer, computer or synced desktop, or no
 * inventory) the selection is dropped, and it does not come back when the
 * scope returns.
 */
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
