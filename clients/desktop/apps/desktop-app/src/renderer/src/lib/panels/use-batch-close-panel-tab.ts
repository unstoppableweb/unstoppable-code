import { useMemo, useSyncExternalStore } from 'react';
import type { PanelTabModel } from '@canopy/ui-shared/panels';
import { desktopFileSessionController } from '@/lib/file-viewer/desktop-file-session-controller';
import { canBatchClosePanelTab } from './chat-panel-sync';

const subscribe = (listener: () => void): (() => void) =>
  desktopFileSessionController.subscribe(listener);
const dirtyKey = (): string =>
  desktopFileSessionController.dirtyTabIds().sort().join('\u0000');

export function useCanBatchClosePanelTab(): (
  tab: Pick<PanelTabModel, 'kind' | 'instance'>,
) => boolean {
  const key = useSyncExternalStore(subscribe, dirtyKey);
  return useMemo(
    () =>
      (tab: Pick<PanelTabModel, 'kind' | 'instance'>): boolean =>
        canBatchClosePanelTab(tab),
    [key],
  );
}
