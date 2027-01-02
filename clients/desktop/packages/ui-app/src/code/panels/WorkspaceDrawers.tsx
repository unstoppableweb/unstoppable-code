import { useLayoutEffect } from 'react';
import {
  syncPanelDrawerVisibility,
  type WorktreePanelLayout,
} from './panel-layout-store';

export function useWorkspaceDrawers(
  key: string,
  layout: WorktreePanelLayout | undefined,
  anchor: string,
  side?: string,
  terminal?: string,
  activity?: string,
): void {
  const host = layout?.groups[anchor];
  const revision =
    host && !host.collapsed && !layout?.maximizedGroupId
      ? layout?.revision
      : undefined;
  useLayoutEffect(() => {
    if (revision !== undefined)
      syncPanelDrawerVisibility(key, [side, terminal, activity]);
  }, [key, revision, side, terminal, activity]);
}
