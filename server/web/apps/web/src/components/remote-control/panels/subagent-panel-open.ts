/** Store-level opening and reveal helpers for Portal's subagent panel kinds. */
import {
  clampPanelTitle,
  isSubagentChatPanelInstance,
  type SubagentKind,
} from '@canopy/protocol';
import {
  findPanelByInstanceKey,
  getPanelInstanceKey,
  usePanelLayoutStore,
  type PanelInstanceLocation,
} from '@canopy/ui-app/panel-layout-store';
import { useSubagentViewStateStore } from '@canopy/ui-app/subagents';
import { revealRemoteControlPanelLocation } from './remote-control-panel-activation';

const SUBAGENTS_PANEL_ID = 'panel-subagents';
const SUBAGENTS_PANEL_TITLE = 'Subagents';
const SUBAGENT_CHAT_FALLBACK_TITLE = 'Subagent';

export interface RemoteControlSubagentChatPanelIdentity {
  readonly rootChatId: string;
  readonly subagentId: string;
}

export interface RemoteControlSubagentChatPanelTarget extends RemoteControlSubagentChatPanelIdentity {
  readonly subagentKind: SubagentKind;
  readonly title: string;
}

/** Deterministic panel id for a bound subagent chat tab. */
export function remoteControlSubagentChatPanelIdFor(
  rootChatId: string,
  subagentId: string,
): string {
  return `panel-subagent-chat-${encodeURIComponent(rootChatId)}:${encodeURIComponent(subagentId)}`;
}

/** Find a subagent chat by its root-chat/subagent pair across the layout family. */
export function findRemoteControlSubagentChatPanel(
  worktreeKey: string,
  target: RemoteControlSubagentChatPanelIdentity,
): PanelInstanceLocation | null {
  return findPanelByInstanceKey(
    worktreeKey,
    getPanelInstanceKey({
      kind: 'subagent-chat',
      instance: {
        rootChatId: target.rootChatId,
        subagentId: target.subagentId,
      },
    }),
  );
}

/** Reveal the worktree's Subagents singleton, or add it to a requested group. */
export function openRemoteControlSubagentsPanel(
  worktreeKey: string,
  options?: { readonly groupId?: string },
): PanelInstanceLocation | null {
  const instanceKey = getPanelInstanceKey({
    kind: 'subagents',
    instance: undefined,
  });
  const existing = findPanelByInstanceKey(worktreeKey, instanceKey);
  if (existing !== null) return revealRemoteControlPanelLocation(existing);

  const store = usePanelLayoutStore.getState();
  const layout = store.layouts[worktreeKey];
  if (!layout) return null;
  const groupId = options?.groupId ?? layout.activeGroupId;
  if (groupId === null || groupId === undefined) return null;

  const panelId = store.addTab(worktreeKey, groupId, 'subagents', {
    panelId: SUBAGENTS_PANEL_ID,
    title: SUBAGENTS_PANEL_TITLE,
  });
  if (panelId === null) return null;
  return revealRemoteControlPanelLocation({
    layoutKey: worktreeKey,
    groupId,
    panelId,
  });
}

/** Reveal Subagents with the root chat and workflow tree node selected. */
export function openRemoteControlSubagentsPanelFocusedOnNode(
  worktreeKey: string,
  rootChatId: string,
  nodeId: string,
): PanelInstanceLocation | null {
  const location = openRemoteControlSubagentsPanel(worktreeKey);
  if (location === null) return null;

  const viewState = useSubagentViewStateStore.getState();
  viewState.setSelectedRoot(worktreeKey, rootChatId);
  viewState.setFocus(worktreeKey, rootChatId, nodeId);
  return location;
}

/** Open a bound subagent chat beside its root chat, or in the active group. */
export function openRemoteControlSubagentChatPanel(
  worktreeKey: string,
  target: RemoteControlSubagentChatPanelTarget,
): PanelInstanceLocation | null {
  const instance = {
    rootChatId: target.rootChatId,
    subagentId: target.subagentId,
    subagentKind: target.subagentKind,
  };
  if (!isSubagentChatPanelInstance(instance)) return null;

  const existing = findRemoteControlSubagentChatPanel(worktreeKey, instance);
  if (existing !== null) return revealRemoteControlPanelLocation(existing);

  const store = usePanelLayoutStore.getState();
  const rootChat = findPanelByInstanceKey(
    worktreeKey,
    getPanelInstanceKey({
      kind: 'chat',
      instance: { chatTabId: instance.rootChatId },
    }),
  );
  const layoutKey = rootChat?.layoutKey ?? worktreeKey;
  const layout = store.layouts[layoutKey];
  const groupId = rootChat?.groupId ?? layout?.activeGroupId;
  if (!layout || groupId === null || groupId === undefined) return null;

  const trimmedTitle = target.title.trim();
  const title =
    trimmedTitle.length === 0
      ? SUBAGENT_CHAT_FALLBACK_TITLE
      : clampPanelTitle(trimmedTitle);
  const panelId = store.addTab(layoutKey, groupId, 'subagent-chat', {
    panelId: remoteControlSubagentChatPanelIdFor(
      instance.rootChatId,
      instance.subagentId,
    ),
    title,
    instance,
  });
  if (panelId === null) return null;
  return revealRemoteControlPanelLocation({ layoutKey, groupId, panelId });
}
