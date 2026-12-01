import {
  findPanelByInstanceKey,
  usePanelLayoutStore,
} from '@canopy/ui-app/panel-layout-store';
import { requestTerminalSpawn } from '@canopy/ui-app/terminal-core';
import { cloudTerminalScopeFor } from './terminal-panel-activation';

/** Keep one placeholder per layout family until the mounted pane binds a session. */
export function createCloudTerminalPanel(
  worktreeKey: string,
  groupId?: string,
): string | null {
  const store = usePanelLayoutStore.getState();
  const existing = findPanelByInstanceKey(worktreeKey, 'terminal:');
  const layoutKey = existing?.layoutKey ?? worktreeKey;
  const layout = store.layouts[layoutKey];
  if (!layout) return null;
  const destination = existing?.groupId ?? groupId ?? layout.activeGroupId;
  if (!destination) return null;
  const panelId =
    existing?.panelId ??
    store.addTab(layoutKey, destination, 'terminal', {
      panelId: `panel-terminal-pending-${crypto.randomUUID()}`,
    });
  if (!panelId) return null;
  store.selectTab(layoutKey, destination, panelId);
  requestTerminalSpawn({
    ...cloudTerminalScopeFor(worktreeKey),
    mode: 'ensure',
    panelId,
    layoutKey,
  });
  return panelId;
}
