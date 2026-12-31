import {
  findPanelByInstanceKey,
  getPanelInstanceKey,
  pickContentTargetGroupId,
  usePanelLayoutStore,
} from '@canopy/ui-app/panel-layout-store';
import { createCloudTerminalPanel } from './terminal-panel-creation';
import { remoteControlChatPanelId } from './chat-panel-binding';
import { revealRemoteControlPanelLocation } from './remote-control-panel-activation';

export function openRemoteControlFilePanel(
  worktreeKey: string,
  title: string,
  instance: Readonly<Record<string, string>>,
): void {
  const store = usePanelLayoutStore.getState();
  const layout = store.layouts[worktreeKey];
  const targetGroupId =
    (layout === undefined ? null : pickContentTargetGroupId(layout)) ??
    'group-chat';
  const reveal = (
    layoutKey: string,
    groupId: string,
    panelId: string,
  ): void => {
    revealRemoteControlPanelLocation({ layoutKey, groupId, panelId });
  };
  const intoTarget = (groupId: string, panelId: string): string =>
    groupId !== targetGroupId &&
    store.movePanel(worktreeKey, panelId, targetGroupId, 'center')
      ? targetGroupId
      : groupId;

  const existing = findPanelByInstanceKey(
    worktreeKey,
    getPanelInstanceKey({ kind: 'file-diff', instance }),
  );
  if (existing !== null) {
    reveal(
      existing.layoutKey,
      existing.layoutKey === worktreeKey
        ? intoTarget(existing.groupId, existing.panelId)
        : existing.groupId,
      existing.panelId,
    );
    return;
  }

  const groups = Object.entries(layout?.groups ?? {});
  const fileTabGroup =
    groups.find(
      ([groupId, group]) =>
        groupId === targetGroupId &&
        group.tabs.some((tab) => tab.kind === 'file-diff'),
    ) ??
    groups.find(([, group]) =>
      group.tabs.some((tab) => tab.kind === 'file-diff'),
    );
  const fileTab = fileTabGroup?.[1].tabs.find(
    (tab) => tab.kind === 'file-diff',
  );
  if (fileTabGroup !== undefined && fileTab !== undefined) {
    const groupId = intoTarget(fileTabGroup[0], fileTab.panelId);
    if (
      usePanelLayoutStore
        .getState()
        .replaceTab(worktreeKey, groupId, fileTab.panelId, {
          panelId: fileTab.panelId,
          kind: 'file-diff',
          title,
          instance,
        })
    ) {
      reveal(worktreeKey, groupId, fileTab.panelId);
    }
    return;
  }

  const panelId = store.addTab(worktreeKey, targetGroupId, 'file-diff', {
    title,
    instance,
  });
  if (panelId !== null) reveal(worktreeKey, targetGroupId, panelId);
}

export function retargetRemoteControlFilePanel(
  worktreeKey: string,
  from: Readonly<Record<string, string>>,
  title: string,
  to: Readonly<Record<string, string>>,
): void {
  const bound = findPanelByInstanceKey(
    worktreeKey,
    getPanelInstanceKey({ kind: 'file-diff', instance: from }),
  );
  if (bound === null) return;
  usePanelLayoutStore
    .getState()
    .replaceTab(bound.layoutKey, bound.groupId, bound.panelId, {
      panelId: bound.panelId,
      kind: 'file-diff',
      title,
      instance: to,
    });
}

export function closeRemoteControlTabKeepingChat(
  layoutKey: string,
  groupId: string,
  panelId: string,
  selectedChatId: string | undefined,
): void {
  const store = usePanelLayoutStore.getState();
  const wasActive =
    store.layouts[layoutKey]?.groups[groupId]?.activePanelId === panelId;
  store.closeTab(layoutKey, groupId, panelId);
  if (wasActive && selectedChatId !== undefined) {
    store.selectTab(
      layoutKey,
      groupId,
      remoteControlChatPanelId(selectedChatId),
    );
  }
}

export function closeRemoteControlFilePanel(
  worktreeKey: string,
  instance: Readonly<Record<string, string>>,
  selectedChatId: string | undefined,
): void {
  const bound = findPanelByInstanceKey(
    worktreeKey,
    getPanelInstanceKey({ kind: 'file-diff', instance }),
  );
  if (bound === null) return;
  closeRemoteControlTabKeepingChat(
    bound.layoutKey,
    bound.groupId,
    bound.panelId,
    selectedChatId,
  );
}

export function openWorkspacePanel(
  worktreeKey: string,
  kind: 'activity-section' | 'file-explorer' | 'terminal' | 'activity-card',
  fillEmpty = false,
): void {
  const store = usePanelLayoutStore.getState();
  const layout = store.layouts[worktreeKey];
  if (!layout) return;
  for (const [groupId, group] of Object.entries(layout.groups)) {
    const tab = group.tabs.find(
      (item) =>
        item.kind === kind &&
        (kind !== 'activity-card' ||
          item.instance?.sectionId === 'changed-files'),
    );
    if (tab) {
      revealRemoteControlPanelLocation({
        layoutKey: worktreeKey,
        groupId,
        panelId: tab.panelId,
      });
      return;
    }
  }
  const chat =
    Object.keys(layout.groups).find((id) =>
      layout.groups[id]?.tabs.some((tab) => tab.kind === 'chat'),
    ) ?? layout.activeGroupId;
  if (!chat) return;
  if (layout.maximizedGroupId)
    store.maximizeGroup(worktreeKey, layout.maximizedGroupId, false);
  const empty = [chat, ...Object.keys(layout.groups)].find(
    (id) => layout.groups[id]?.tabs.length === 0,
  );
  if (fillEmpty && empty) {
    store.addTab(worktreeKey, empty, kind);
    return;
  }
  if (kind === 'activity-card') {
    store.addTab(worktreeKey, chat, kind, {
      title: 'Changes',
      instance: { sectionId: 'changed-files' },
    });
    return;
  }
  const created = store.splitGroup(
    worktreeKey,
    chat,
    kind === 'terminal' ? 'down' : 'right',
    { kind },
  );
  if (created && kind === 'terminal')
    createCloudTerminalPanel(worktreeKey, created);
}
