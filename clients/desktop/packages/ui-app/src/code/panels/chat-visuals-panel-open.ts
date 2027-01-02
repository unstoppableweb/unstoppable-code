import type { PanelKind } from '@canopy/protocol';
import {
  findPanelByInstanceKey,
  getPanelInstanceKey,
  usePanelLayoutStore,
  type PanelInstanceLocation,
} from './panel-layout-store';
import {
  createChatSiblingGroupToRight,
  pickReusableChatSiblingGroupId,
  rollbackCreatedChatSiblingGroup,
} from './sibling-panel-placement';

export const CHAT_VISUALS_PANEL_KIND = 'chat-visuals' satisfies PanelKind;
export const CHAT_VISUALS_PANEL_TITLE = 'Chat visuals';

export function rebindChatVisualsPanel(
  worktreeKey: string,
  chatId: string,
): PanelInstanceLocation | null {
  const existing = findPanelByInstanceKey(
    worktreeKey,
    getPanelInstanceKey({ kind: CHAT_VISUALS_PANEL_KIND }),
  );
  if (!existing) return null;
  const store = usePanelLayoutStore.getState();
  const tab = store.layouts[existing.layoutKey]?.groups[
    existing.groupId
  ]?.tabs.find((candidate) => candidate.panelId === existing.panelId);
  if (!tab) return null;
  if (tab.instance?.chatId === chatId) return existing;
  return store.replaceTab(existing.layoutKey, existing.groupId, tab.panelId, {
    ...tab,
    instance: { chatId },
  })
    ? existing
    : null;
}

function revealChatVisualsPanel(location: PanelInstanceLocation): void {
  const store = usePanelLayoutStore.getState();
  const maximizedGroupId =
    store.layouts[location.layoutKey]?.maximizedGroupId ?? null;
  if (maximizedGroupId !== null && maximizedGroupId !== location.groupId)
    store.maximizeGroup(location.layoutKey, maximizedGroupId, false);
  store.ensureGroupExpanded(location.layoutKey, location.groupId);
  store.selectTab(location.layoutKey, location.groupId, location.panelId);
  store.focusGroup(location.layoutKey, location.groupId);
}

export interface OpenChatVisualsPanelRequest {
  readonly worktreeKey: string;
  readonly chatTabId: string;
  readonly chatId: string;
}

export function openChatVisualsPanel({
  worktreeKey,
  chatTabId,
  chatId,
}: OpenChatVisualsPanelRequest): boolean {
  const store = usePanelLayoutStore.getState();
  const existing = rebindChatVisualsPanel(worktreeKey, chatId);
  if (existing) {
    revealChatVisualsPanel(existing);
    return true;
  }

  const origin = findPanelByInstanceKey(
    worktreeKey,
    getPanelInstanceKey({ kind: 'chat', instance: { chatTabId } }),
  );
  if (!origin) return false;
  const layout = store.layouts[origin.layoutKey];
  if (!layout) return false;
  const reusableGroupId = pickReusableChatSiblingGroupId(
    layout,
    origin.groupId,
  );
  const created =
    reusableGroupId === null
      ? createChatSiblingGroupToRight(origin.layoutKey, origin.groupId)
      : null;
  const groupId = reusableGroupId ?? created?.groupId;
  if (groupId === undefined) return false;
  if (reusableGroupId !== null)
    store.ensureGroupExpanded(origin.layoutKey, groupId);
  const panelId = store.addTab(
    origin.layoutKey,
    groupId,
    CHAT_VISUALS_PANEL_KIND,
    { title: CHAT_VISUALS_PANEL_TITLE, instance: { chatId } },
  );
  if (panelId === null) {
    if (created) rollbackCreatedChatSiblingGroup(origin.layoutKey, created);
    return false;
  }
  revealChatVisualsPanel({ layoutKey: origin.layoutKey, groupId, panelId });
  return true;
}
