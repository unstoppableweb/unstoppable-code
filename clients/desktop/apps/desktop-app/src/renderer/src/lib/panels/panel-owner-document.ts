import { useCallback, useSyncExternalStore } from 'react';
import { usePanelWindowsStore } from '@/stores/panelWindowsStore';
import { usePanelPlacement } from './panel-placement-context';

function rendererDocument(): Document | undefined {
  return typeof document === 'undefined' ? undefined : document;
}

export function usePanelOwnerDocument(): Document | undefined {
  const placement = usePanelPlacement();
  const layoutKey = placement?.layoutKey ?? null;
  return usePanelWindowsStore((state) => {
    if (layoutKey === null) return rendererDocument();
    const auxWindow = Object.values(state.auxWindows).find(
      (record) => record.layoutKey === layoutKey,
    );
    if (auxWindow === undefined || auxWindow.childWindow.closed) {
      return rendererDocument();
    }
    return auxWindow.childWindow.document ?? rendererDocument();
  });
}

function alwaysVisible(): boolean {
  return true;
}

function noopSubscribe(): () => void {
  return (): void => {};
}

export function useDocumentVisible(
  ownerDocument: Document | undefined,
): boolean {
  const subscribe = useCallback(
    (onChange: () => void): (() => void) => {
      if (ownerDocument === undefined) return noopSubscribe();
      ownerDocument.addEventListener('visibilitychange', onChange);
      return (): void => {
        ownerDocument.removeEventListener('visibilitychange', onChange);
      };
    },
    [ownerDocument],
  );
  const getSnapshot = useCallback(
    (): boolean =>
      ownerDocument === undefined
        ? true
        : ownerDocument.visibilityState !== 'hidden',
    [ownerDocument],
  );
  return useSyncExternalStore(subscribe, getSnapshot, alwaysVisible);
}
