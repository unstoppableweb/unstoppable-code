import { getActivePanel, type ActivePanelInfo } from '@/lib/newTabShortcut';
import { closePanelTab } from '@/lib/panels/chat-panel-sync';
import { isLastTabOfFixedGroup } from '@/lib/panels/fixed-group-close';
import {
  getPanelLayoutViewModel,
  makeWorktreePanelKey,
  usePanelLayoutStore,
} from '@/stores/panelLayoutStore';
import { getWorkspaceLayoutMode } from '@/stores/workspaceLayoutModeStore';

export interface RunCloseTabShortcutParams {
  projectId: string;
  worktreeId: string;
  layoutKey?: string;
}

export function runCloseTabShortcut(
  params: RunCloseTabShortcutParams,
): string | null {
  const panelKey =
    params.layoutKey ??
    makeWorktreePanelKey(params.projectId, params.worktreeId);
  const activePanel = getActivePanel(panelKey);
  if (activePanel === null) {
    return null;
  }
  closePanelTab(panelKey, activePanel.groupId, activePanel.panelId);
  return activePanel.kind;
}

export function hasCloseableTabForShortcut(
  params: RunCloseTabShortcutParams,
): boolean {
  const panelKey =
    params.layoutKey ??
    makeWorktreePanelKey(params.projectId, params.worktreeId);
  const activePanel = getActivePanel(panelKey);
  if (activePanel === null) {
    return false;
  }
  if (isKeptOpenByFixedTopology(panelKey, activePanel)) {
    return false;
  }
  if (activePanel.kind !== 'chat') {
    return true;
  }
  const viewModel = getPanelLayoutViewModel(panelKey);
  if (viewModel === null) {
    return false;
  }
  let chatPanels = 0;
  for (const group of viewModel.groups) {
    for (const tab of group.tabs) {
      if (tab.kind === 'chat') {
        chatPanels += 1;
      }
    }
  }
  return chatPanels > 1;
}

function isKeptOpenByFixedTopology(
  panelKey: string,
  activePanel: ActivePanelInfo,
): boolean {
  if (getWorkspaceLayoutMode(panelKey) !== 'minimal') {
    return false;
  }

  return isLastTabOfFixedGroup(
    usePanelLayoutStore.getState().layouts[panelKey]?.groups,
    activePanel.panelId,
  );
}
