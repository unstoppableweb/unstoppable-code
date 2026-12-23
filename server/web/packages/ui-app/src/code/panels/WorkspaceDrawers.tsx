import { useLayoutEffect } from 'react';
import { syncPanelDrawerVisibility } from './panel-layout-store';
/** Only the groups with a dedicated toggle can give up their collapsed bar. */
export function useWorkspaceDrawers(
  key: string,
  revision: number | undefined,
  side?: string,
  terminal?: string,
  activity?: string,
): void {
  useLayoutEffect(() => {
    if (revision !== undefined)
      syncPanelDrawerVisibility(key, [side, terminal, activity]);
  }, [key, revision, side, terminal, activity]);
}
