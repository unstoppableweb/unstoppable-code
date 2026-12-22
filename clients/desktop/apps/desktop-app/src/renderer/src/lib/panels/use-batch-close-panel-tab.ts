import { useMemo, useSyncExternalStore } from 'react';
import type { PanelTabModel } from '@canopy/ui-shared/panels';
import { desktopFileSessionController } from '@/lib/file-viewer/desktop-file-session-controller';
import { canBatchClosePanelTab } from './chat-panel-sync';

const subscribe = (listener: () => void): (() => void) =>
  desktopFileSessionController.subscribe(listener);
// Changes only when a file gains or loses its unsaved edits, so the grid
// re-renders for that and not for every keystroke.
const dirtyKey = (): string =>
  desktopFileSessionController.dirtyTabIds().sort().join('\u0000');

/**
 * {@link canBatchClosePanelTab} for the panel hosts. Its identity follows the
 * set of files with unsaved edits, so the `⌄` list's Close N count follows
 * autosave while the list is open.
 */
export function useCanBatchClosePanelTab(): (
  tab: Pick<PanelTabModel, 'kind' | 'instance'>,
) => boolean {
  const key = useSyncExternalStore(subscribe, dirtyKey);
  // A new function per dirty set, so the hosts' memoized callbacks rebuild.
  return useMemo(
    () =>
      (tab: Pick<PanelTabModel, 'kind' | 'instance'>): boolean =>
        canBatchClosePanelTab(tab),
    [key],
  );
}
