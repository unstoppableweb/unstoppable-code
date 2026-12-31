import type { PanelKind } from '@canopy/protocol';
import {
  usePanelLayoutStore,
  type WorktreePanelLayout,
} from './panel-layout-store';

const HORIZONTAL_GRID_ORIENTATION = 1;
const DEFAULT_CHAT_GROUP_ID = 'group-chat';

export interface CreatedChatSiblingGroup {
  readonly groupId: string;
  readonly collapsedGroupId: string | null;
  readonly previouslyMaximizedGroupId: string | null;
}

export const CHAT_SIBLING_CONTENT_KINDS: ReadonlySet<PanelKind> =
  new Set<PanelKind>([
    'file-diff',
    'browser',
    'change-diagram',
    'pipeline-execution',
    'plan',
    'plan-diagram',
    'chat-visuals',
    'subagents',
    'subagent-chat',
  ]);

export function pickReusableChatSiblingGroupId(
  layout: WorktreePanelLayout,
  originGroupId: string,
  contentKinds: ReadonlySet<PanelKind> = CHAT_SIBLING_CONTENT_KINDS,
): string | null {
  for (const groupId of new Set([
    ...layout.mruGroupIds,
    ...Object.keys(layout.groups),
  ])) {
    if (groupId === originGroupId) continue;
    const group = layout.groups[groupId];
    if (
      group !== undefined &&
      group.tabs.some((tab) => contentKinds.has(tab.kind)) &&
      !group.tabs.some((tab) => tab.kind === 'chat')
    ) {
      return groupId;
    }
  }
  return null;
}

export function pickContentTargetGroupId(
  layout: WorktreePanelLayout,
): string | null {
  for (const groupId of layout.mruGroupIds) {
    const group = layout.groups[groupId];
    if (group?.tabs.some((tab) => tab.kind === 'chat')) {
      return groupId;
    }
  }
  if (layout.groups[DEFAULT_CHAT_GROUP_ID] !== undefined) {
    return DEFAULT_CHAT_GROUP_ID;
  }
  return layout.activeGroupId ?? Object.keys(layout.groups)[0] ?? null;
}

export type FilePanelPlacementPolicy = 'chat-group' | 'documents-group';

export interface ChatPanelAnchor {
  readonly groupId: string;
  readonly panelId: string;
  readonly chatTabId: string;
}

function groupIdsInMruOrder(layout: WorktreePanelLayout): string[] {
  const ordered: string[] = [];
  const seen = new Set<string>();
  for (const groupId of [
    ...layout.mruGroupIds,
    ...Object.keys(layout.groups),
  ]) {
    if (!seen.has(groupId) && layout.groups[groupId] !== undefined) {
      seen.add(groupId);
      ordered.push(groupId);
    }
  }
  return ordered;
}

function chatAnchorFor(
  groupId: string,
  tab: WorktreePanelLayout['groups'][string]['tabs'][number],
): ChatPanelAnchor | null {
  const chatTabId = tab.kind === 'chat' ? tab.instance?.chatTabId : undefined;
  return chatTabId === undefined
    ? null
    : { groupId, panelId: tab.panelId, chatTabId };
}

function chatAnchors(
  layout: WorktreePanelLayout,
  groupIds: readonly string[],
): ChatPanelAnchor[] {
  return groupIds.flatMap((groupId) =>
    (layout.groups[groupId]?.tabs ?? []).flatMap((tab) => {
      const anchor = chatAnchorFor(groupId, tab);
      return anchor === null ? [] : [anchor];
    }),
  );
}

export function resolveChatPanelAnchor(
  layout: WorktreePanelLayout,
  preferredChatTabIds: readonly (string | null | undefined)[],
): ChatPanelAnchor | null {
  const anchors = chatAnchors(layout, groupIdsInMruOrder(layout));
  for (const chatTabId of preferredChatTabIds) {
    const preferred = anchors.find((anchor) => anchor.chatTabId === chatTabId);
    if (preferred !== undefined) {
      return preferred;
    }
  }
  return (
    anchors.find(
      (anchor) =>
        layout.groups[anchor.groupId]?.activePanelId === anchor.panelId,
    ) ??
    anchors[0] ??
    null
  );
}

function fullHeightRightmostGroupId(layoutKey: string): string | null {
  const serialized = usePanelLayoutStore.getState().serializeLayout(layoutKey);
  const root = serialized?.grid.root;
  if (
    serialized?.grid.orientation !== HORIZONTAL_GRID_ORIENTATION ||
    root?.type !== 'branch' ||
    root.children.length < 2
  ) {
    return null;
  }
  const rightmost = root.children[root.children.length - 1];
  return rightmost?.type === 'leaf' ? rightmost.groupId : null;
}

export function createChatSiblingGroupToRight(
  layoutKey: string,
  originGroupId: string,
  options: { readonly activate?: boolean } = {},
): CreatedChatSiblingGroup | null {
  const store = usePanelLayoutStore.getState();
  const activate = options.activate !== false;
  const previouslyMaximizedGroupId =
    store.layouts[layoutKey]?.maximizedGroupId ?? null;
  const rightmostGroupId = fullHeightRightmostGroupId(layoutKey);
  const rightmostGroup =
    rightmostGroupId === null
      ? undefined
      : store.layouts[layoutKey]?.groups[rightmostGroupId];

  if (activate && previouslyMaximizedGroupId !== null) {
    store.maximizeGroup(layoutKey, previouslyMaximizedGroupId, false);
  }
  const collapsedGroupId =
    activate &&
    rightmostGroupId !== null &&
    rightmostGroupId !== originGroupId &&
    !rightmostGroup?.tabs.some((tab) => tab.kind === 'chat') &&
    store.collapseGroup(layoutKey, rightmostGroupId)
      ? rightmostGroupId
      : null;

  const groupId = activate
    ? store.splitGroup(layoutKey, originGroupId, 'right')
    : store.splitGroup(layoutKey, originGroupId, 'right', undefined, {
        activate: false,
      });
  if (groupId !== null) {
    return {
      groupId,
      collapsedGroupId,
      previouslyMaximizedGroupId,
    };
  }

  if (collapsedGroupId !== null) {
    usePanelLayoutStore
      .getState()
      .expandGroup(layoutKey, collapsedGroupId, { focus: false });
  }
  if (previouslyMaximizedGroupId !== null) {
    usePanelLayoutStore
      .getState()
      .maximizeGroup(layoutKey, previouslyMaximizedGroupId, true);
  }
  return null;
}

export function rollbackCreatedChatSiblingGroup(
  layoutKey: string,
  created: CreatedChatSiblingGroup,
): void {
  const store = usePanelLayoutStore.getState();
  store.closeGroup(layoutKey, created.groupId);
  if (created.collapsedGroupId !== null) {
    usePanelLayoutStore
      .getState()
      .expandGroup(layoutKey, created.collapsedGroupId, { focus: false });
  }
  if (created.previouslyMaximizedGroupId !== null) {
    usePanelLayoutStore
      .getState()
      .maximizeGroup(layoutKey, created.previouslyMaximizedGroupId, true);
  }
}
