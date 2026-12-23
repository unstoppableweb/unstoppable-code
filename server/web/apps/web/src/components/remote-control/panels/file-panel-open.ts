/** Store-level opening of Portal's file and diff viewer tab. */
import {
  findPanelByInstanceKey,
  getPanelInstanceKey,
  pickContentTargetGroupId,
  usePanelLayoutStore,
} from '@canopy/ui-app/panel-layout-store';
import { createCloudTerminalPanel } from './terminal-panel-creation';
import { remoteControlChatPanelId } from './chat-panel-binding';
import { revealRemoteControlPanelLocation } from './remote-control-panel-activation';

/**
 * Opens a file or diff in the worktree's single file tab, in the group
 * holding the chat as desktop does (not the group last clicked, which is the
 * Activity rail when a changed file is clicked there). The tab already
 * showing it is revealed; otherwise the worktree's file tab is retargeted
 * (moved to the chat group first, so a tab an earlier open or the user left
 * elsewhere never goes stale); otherwise one is added. The result is always
 * revealed, leaving another group's maximize.
 */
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
  // Leaves a maximize held by another group and expands the destination.
  const reveal = (
    layoutKey: string,
    groupId: string,
    panelId: string,
  ): void => {
    revealRemoteControlPanelLocation({ layoutKey, groupId, panelId });
  };
  // Moves a tab to the chat group; where a move is refused it stays put.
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

  // The shell shows one selection per worktree, so it keeps one file tab:
  // the chat group's, else one in any other group.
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

/**
 * Points the file tab bound to `from` at `to` in place, without revealing it:
 * the tab of a renamed file follows its new path (CAN-6507).
 */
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

/**
 * Closes a non-chat tab and, when it was its group's active tab, shows the
 * selected chat again if that chat shares the group. The store would
 * activate the closed tab's neighbor instead: the last chat for a file tab,
 * which sits after the chats, and the strip bridge then adopts it as the
 * selected chat. Both writes land in one event, so the bridge's effect only
 * sees the result; keep them together.
 */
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
  // `selectTab` ignores a chat panel outside this group.
  if (wasActive && selectedChatId !== undefined) {
    store.selectTab(
      layoutKey,
      groupId,
      remoteControlChatPanelId(selectedChatId),
    );
  }
}

/** Closes the file tab bound to `instance` ("Back to chat"). */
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

/** Share the same destinations between Activity actions and the chat strip.
 * Reveal an existing tab even if it is in a user-created group. */
export function openWorkspacePanel(
  worktreeKey: string,
  kind: 'activity-section' | 'file-explorer' | 'terminal' | 'activity-card',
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
