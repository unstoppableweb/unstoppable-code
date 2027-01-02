import { ensureTerminalPanelVisible } from '@/lib/panels/terminal-panel-activation';
import { requestBrowserUrlFocus } from '@/lib/browserUrlFocus';
import { requestTerminalSpawn } from '@/lib/terminalSpawnRequests';
import { registerPendingBrowserActivation } from '@/lib/panels/browser-panel-activation';
import { browserPanelIdFor } from '@/lib/panels/browser-panel-identity';
import { shownBotPanelLayout } from '@/lib/panels/bot-work-panel';
import { ensureMinimalDestination } from '@/lib/panels/minimal-layout';
import {
  resolveNewTabSurface,
  type NewTabSurfaceKind,
} from '@/lib/newTabSurface';
import { isInAppBrowserAvailable } from '@/lib/remote-control/in-app-browser-availability';
import { pairedTaskBlocksCommand } from '@/lib/panels/paired-computer-support';
import { useBrowserStore } from '@/stores/browserStore';
import { getWorkspaceLayoutMode } from '@/stores/workspaceLayoutModeStore';
import {
  getPanelLayoutViewModel,
  makeWorktreePanelKey,
  usePanelLayoutStore,
} from '@/stores/panelLayoutStore';

export type { NewTabSurfaceKind } from '@/lib/newTabSurface';

export interface ActivePanelInfo {
  readonly groupId: string;
  readonly panelId: string;
  readonly kind: string;
}

export function getActivePanel(panelKey: string): ActivePanelInfo | null {
  const viewModel = shownBotPanelLayout(panelKey);
  if (viewModel === null || viewModel.activeGroupId === null) {
    return null;
  }
  const activeGroup = viewModel.groups.find(
    (group) => group.groupId === viewModel.activeGroupId,
  );
  if (!activeGroup || activeGroup.activePanelId === null) {
    return null;
  }
  const activeTab = activeGroup.tabs.find(
    (tab) => tab.panelId === activeGroup.activePanelId,
  );
  if (!activeTab) {
    return null;
  }
  return {
    groupId: activeGroup.groupId,
    panelId: activeTab.panelId,
    kind: activeTab.kind,
  };
}

export function getActivePanelKind(panelKey: string): string | null {
  return getActivePanel(panelKey)?.kind ?? null;
}

export interface RunNewTabShortcutParams {
  projectId: string;
  worktreeId: string;
  layoutKey?: string;
  target: EventTarget | null;
  createChatTab: () => void;
}

async function createBrowserPanel(
  projectId: string,
  worktreeId: string,
  panelKey: string,
): Promise<void> {
  const worktreeKey = makeWorktreePanelKey(projectId, worktreeId);
  const minimal = getWorkspaceLayoutMode(worktreeKey) === 'minimal';
  const destinationKey = minimal ? worktreeKey : panelKey;
  const groupId = minimal
    ? ensureMinimalDestination(worktreeKey, 'browser')
    : (getPanelLayoutViewModel(panelKey)?.activeGroupId ?? null);
  const opened = useBrowserStore.getState().openBrowser(projectId, worktreeId);
  if (opened === null) {
    return;
  }
  const { browserId } = opened;
  const release = registerPendingBrowserActivation(browserId);
  let panelId: string | null = null;
  try {
    panelId =
      groupId === null
        ? null
        : (usePanelLayoutStore
            .getState()
            .addTab(destinationKey, groupId, 'browser', {
              panelId: browserPanelIdFor(browserId),
              instance: { browserId },
            }) ??
          usePanelLayoutStore
            .getState()
            .addTab(destinationKey, groupId, 'browser', {
              instance: { browserId },
            }));
  } finally {
    release();
  }
  if (panelId === null) {
    const { discardOpenedBrowser } =
      await import('@/lib/panels/browser-panel-sync');
    await discardOpenedBrowser(projectId, worktreeId, browserId);
    return;
  }
  void useBrowserStore
    .getState()
    .setActiveBrowser(projectId, worktreeId, browserId);
  requestBrowserUrlFocus(browserId);
}

export function runNewTabShortcut(
  params: RunNewTabShortcutParams,
): NewTabSurfaceKind {
  const { projectId, worktreeId, target, createChatTab } = params;
  const worktreeKey = makeWorktreePanelKey(projectId, worktreeId);
  const panelKey = params.layoutKey ?? worktreeKey;
  const resolved = resolveNewTabSurface({
    target,
    activePanelKind: getActivePanelKind(panelKey),
  });
  const surface =
    (resolved === 'browser' &&
      (!isInAppBrowserAvailable() ||
        pairedTaskBlocksCommand('new-browser-tab', projectId))) ||
    (resolved === 'terminal' &&
      pairedTaskBlocksCommand('new-terminal-tab', projectId))
      ? 'chat'
      : resolved;

  if (surface === 'terminal') {
    const viewModel = getPanelLayoutViewModel(panelKey);
    const source =
      params.layoutKey !== undefined &&
      viewModel !== null &&
      viewModel.activeGroupId !== null
        ? {
            layoutKey: panelKey,
            groupId: viewModel.activeGroupId,
          }
        : undefined;
    ensureTerminalPanelVisible(worktreeKey, source);
    requestTerminalSpawn({
      projectId,
      worktreeId,
      layoutKey: panelKey,
      mode: 'new-tab',
    });
    return surface;
  }

  if (surface === 'browser') {
    void createBrowserPanel(projectId, worktreeId, panelKey).catch(
      () => undefined,
    );
    return surface;
  }

  createChatTab();
  return surface;
}
