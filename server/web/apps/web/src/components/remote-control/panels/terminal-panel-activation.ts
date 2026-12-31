import {
  findPanelByInstanceKey,
  getPanelInstanceKey,
  usePanelLayoutStore,
  type PanelTabDescriptor,
} from '@canopy/ui-app/panel-layout-store';
import { requestTerminalFocus } from '@canopy/ui-app/terminal-core';
import { revealRemoteControlPanelLocation } from './remote-control-panel-activation';

export function cloudTerminalScopeFor(layoutKey: string): {
  projectId: string;
  worktreeId: string;
} {
  const separator = layoutKey.indexOf('/');
  const project = layoutKey.slice(0, separator);
  const cloudPrefix = project.indexOf('cloud:');
  return {
    projectId: cloudPrefix < 0 ? project : project.slice(cloudPrefix),
    worktreeId: layoutKey.slice(separator + 1),
  };
}
export function findCloudTerminalPanel(
  layoutKey: string,
  panelId?: string,
): { groupId: string; tab: PanelTabDescriptor } | undefined {
  const layout = usePanelLayoutStore.getState().layouts[layoutKey];
  if (!layout) return;
  const groups = Object.entries(layout.groups).sort(
    ([a], [b]) =>
      Number(b === layout.activeGroupId) - Number(a === layout.activeGroupId),
  );
  for (const [groupId, group] of groups) {
    const tab = panelId
      ? group.tabs.find(
          (tab) => tab.panelId === panelId && tab.kind === 'terminal',
        )
      : (group.tabs.find(
          (tab) =>
            tab.panelId === group.activePanelId && tab.kind === 'terminal',
        ) ?? group.tabs.find((tab) => tab.kind === 'terminal'));
    if (tab) return { groupId, tab };
  }
}
export function requestSelectedTerminalPanelFocus(
  layoutKey: string,
  groupId: string,
  panelId?: string,
): void {
  const tab = usePanelLayoutStore
    .getState()
    .layouts[layoutKey]?.groups[groupId]?.tabs.find(
      (tab) => tab.panelId === panelId && tab.kind === 'terminal',
    );
  if (tab?.instance?.terminalId) requestTerminalFocus(tab.instance.terminalId);
}

export function revealCloudTerminalPanel(
  worktreeKey: string,
  terminalId: string,
): boolean {
  const location = findPanelByInstanceKey(
    worktreeKey,
    getPanelInstanceKey({ kind: 'terminal', instance: { terminalId } }),
  );
  if (location === null) return false;
  revealRemoteControlPanelLocation(location);
  requestTerminalFocus(terminalId);
  return true;
}
