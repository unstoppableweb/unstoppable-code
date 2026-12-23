import type {
  ISerializedPanelEntry,
  ISerializedPanelNode,
  SerializablePanelLayoutFile,
} from '@canopy/protocol';
import type {
  LiveShareLayout,
  LiveShareLayoutNode,
  LiveShareLayoutTab,
} from '@canopy/protocol/canopy-core';
import { create } from 'zustand';
import {
  makeWorktreePanelKey,
  usePanelLayoutStore,
  type WorktreePanelLayout,
} from '@/stores/panelLayoutStore';

/*
 * Following the owner's view (CAN-10565, docs/live-share.md). The viewer's
 * grid is the owner's layout as the share's layout stream sends it, on a
 * panel layout key of its own that the persistence bridge never hydrates:
 * it lives in memory and goes when the view closes.
 *
 * - Following (the default), each layout replaces the viewer's.
 * - Any change the viewer makes to the layout (selecting or opening a tab,
 *   splitting, moving, closing, maximizing) stops following. Resizing
 *   doesn't: sizes change only `layoutSizeRevisions`, never the record.
 * - "Follow <owner>" applies the latest layout and follows again.
 * - Where the owner's active tab isn't shared, the viewer's group keeps the
 *   tab it showed, if the layout still has it.
 */

/** The panel layout project id of every followed view; never a real project. */
export const LIVE_SHARE_LAYOUT_PROJECT_ID = 'live-share';

export function liveShareLayoutKey(grantId: string): string {
  return makeWorktreePanelKey(LIVE_SHARE_LAYOUT_PROJECT_ID, grantId);
}

/** A tab the viewer opened itself, beside the owner's. */
export type LiveShareLocalTab = LiveShareLayoutTab;

interface FollowState {
  /** Per grant: whether the view follows the owner now. */
  readonly following: Readonly<Record<string, boolean>>;
  /** Per grant: the owner's latest layout. */
  readonly latest: Readonly<Record<string, LiveShareLayout>>;
  /** Per grant: every tab the grid may show, by panel id. */
  readonly tabs: Readonly<
    Record<string, Readonly<Record<string, LiveShareLayoutTab>>>
  >;
}

export const useLiveShareFollowStore = create<FollowState>(() => ({
  following: {},
  latest: {},
  tabs: {},
}));

/** The tab a panel shows in a share's grid, if any. */
export function liveShareTab(
  grantId: string,
  panelId: string,
): LiveShareLayoutTab | undefined {
  return useLiveShareFollowStore.getState().tabs[grantId]?.[panelId];
}

function panelEntry(tab: LiveShareLayoutTab): ISerializedPanelEntry {
  switch (tab.kind) {
    case 'chat':
      return {
        panelId: tab.tabId,
        kind: 'chat',
        instance: { chatTabId: tab.chatId },
      };
    case 'file':
      return {
        panelId: tab.tabId,
        kind: 'file-diff',
        instance: { fileTabId: tab.tabId, filePath: tab.relativePath },
      };
    case 'file-explorer':
      return { panelId: tab.tabId, kind: 'file-explorer' };
    case 'browser':
      return {
        panelId: tab.tabId,
        kind: 'browser',
        instance: { browserId: tab.tabId },
      };
  }
}

/** A followed layout as a panel layout file the grid restores. */
export function viewerPanelFile(
  layout: LiveShareLayout,
  options: {
    /** The tab a group showed before, kept where the owner's isn't shared. */
    readonly previousActive: (groupId: string) => string | null;
    readonly width: number;
    readonly height: number;
  },
): SerializablePanelLayoutFile | null {
  if (layout.root === null) return null;
  const leaves: string[] = [];
  const node = (source: LiveShareLayoutNode): ISerializedPanelNode => {
    if (source.type === 'branch')
      return {
        type: 'branch',
        children: source.children.map(node),
        size: source.size,
      };
    leaves.push(source.groupId);
    const ids = new Set(source.tabs.map((tab) => tab.tabId));
    const previous = options.previousActive(source.groupId);
    const activePanelId =
      source.activeTabId ??
      (previous !== null && ids.has(previous) ? previous : null) ??
      source.tabs[0]?.tabId ??
      null;
    return {
      type: 'leaf',
      groupId: source.groupId,
      panels: source.tabs.map(panelEntry),
      activePanelId,
      size: source.size,
      ...(layout.maximizedGroupId === source.groupId && { maximized: true }),
    };
  };
  const root = node(layout.root);
  // The owner's grid size, from its sizes; the store scales it to ours.
  const extent = (sizes: readonly number[]): number =>
    Math.max(
      1,
      sizes.reduce((total, value) => total + value, 0),
    );
  const primary =
    layout.root.type === 'branch'
      ? extent(layout.root.children.map((child) => child.size))
      : options.width;
  const secondary =
    layout.root.type === 'branch'
      ? Math.max(1, layout.root.size)
      : options.height;
  const horizontal = layout.orientation === 1;
  const activeGroupId =
    layout.activeGroupId !== null && leaves.includes(layout.activeGroupId)
      ? layout.activeGroupId
      : (leaves[0] ?? '');
  return {
    version: 1,
    grid: {
      root,
      orientation: layout.orientation,
      width: horizontal ? primary : secondary,
      height: horizontal ? secondary : primary,
    },
    activeGroupId,
    mostRecentActiveGroupIds: [activeGroupId],
  };
}

function tabsOf(layout: LiveShareLayout): Record<string, LiveShareLayoutTab> {
  const tabs: Record<string, LiveShareLayoutTab> = {};
  const stack: LiveShareLayoutNode[] =
    layout.root === null ? [] : [layout.root];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (node.type === 'branch') stack.push(...node.children);
    else for (const tab of node.tabs) tabs[tab.tabId] = tab;
  }
  return tabs;
}

/**
 * What a viewer's change to the layout touches: the groups, their tabs and
 * active tabs, the topology and the maximized group. Sizes and which group
 * has focus aren't in it, so a resize or a click into a group keeps following.
 */
export function layoutSignature(
  layout: WorktreePanelLayout | undefined,
): string {
  if (!layout) return '';
  return JSON.stringify([
    layout.revision,
    layout.maximizedGroupId,
    Object.entries(layout.groups)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([groupId, group]) => [
        groupId,
        group.tabs.map((tab) => tab.panelId),
        group.activePanelId,
      ]),
  ]);
}

/** Signatures of the layouts this module applied, by grant. */
const applied = new Map<string, string>();
let applying = false;

/** Whether a store change now is this module's own apply. */
export function applyingLiveShareLayout(): boolean {
  return applying;
}

export function appliedLiveShareSignature(grantId: string): string | undefined {
  return applied.get(grantId);
}

/**
 * Replaces the viewer's grid with `layout`. Returns false when there is
 * nothing shared to show (the caller shows its own state then).
 */
export function applyLiveShareLayout(
  grantId: string,
  layout: LiveShareLayout,
  size: { readonly width: number; readonly height: number },
): boolean {
  const key = liveShareLayoutKey(grantId);
  const store = usePanelLayoutStore.getState();
  const existing = store.layouts[key];
  const file = viewerPanelFile(layout, {
    previousActive: (groupId) =>
      existing?.groups[groupId]?.activePanelId ?? null,
    width: size.width,
    height: size.height,
  });
  if (file === null) {
    // An explicit empty projection withdraws the previous view. Let the
    // grid show its fallback chat or empty state while still following.
    applied.delete(grantId);
    if (existing) store.disposeLayout(key);
    useLiveShareFollowStore.setState((state) => ({
      tabs: without(state.tabs, grantId),
    }));
    return false;
  }
  useLiveShareFollowStore.setState((state) => ({
    tabs: { ...state.tabs, [grantId]: tabsOf(layout) },
  }));
  applying = true;
  let restored: boolean;
  try {
    restored = store.restoreLayout(key, file, size);
  } finally {
    applying = false;
  }
  applied.set(
    grantId,
    layoutSignature(usePanelLayoutStore.getState().layouts[key]),
  );
  return restored;
}

/** A new layout from the owner: kept, and applied while following. */
export function receiveLiveShareLayout(
  grantId: string,
  layout: LiveShareLayout,
): void {
  const state = useLiveShareFollowStore.getState();
  const latest = state.latest[grantId];
  // Revisions only grow; an older one (a reconnect's replay) is dropped.
  if (latest && latest.revision > layout.revision) return;
  useLiveShareFollowStore.setState({
    latest: { ...state.latest, [grantId]: layout },
  });
}

/**
 * The layout stream opens again (a reconnect): the owner's computer may have
 * restarted and counts revisions from 1 again, so the next layout is taken
 * whatever its revision. The grid keeps showing the last one meanwhile.
 */
export function restartLiveShareRevisions(grantId: string): void {
  const state = useLiveShareFollowStore.getState();
  if (state.latest[grantId] === undefined) return;
  useLiveShareFollowStore.setState({ latest: without(state.latest, grantId) });
}

/** Opens a file the viewer chose, in the grid's active group. */
export function openLiveShareLocalFile(
  grantId: string,
  file: { readonly fileRootId: string; readonly relativePath: string },
): void {
  const key = liveShareLayoutKey(grantId);
  const store = usePanelLayoutStore.getState();
  const layout = store.layouts[key];
  if (!layout) return;
  const tabs = useLiveShareFollowStore.getState().tabs[grantId] ?? {};
  // Already open: select it.
  for (const [groupId, group] of Object.entries(layout.groups))
    for (const entry of group.tabs) {
      const tab = tabs[entry.panelId];
      if (
        tab?.kind === 'file' &&
        tab.fileRootId === file.fileRootId &&
        tab.relativePath === file.relativePath
      ) {
        store.selectTab(key, groupId, entry.panelId);
        return;
      }
    }
  const groupId = layout.activeGroupId ?? Object.keys(layout.groups)[0];
  if (groupId === undefined) return;
  const tabId = `local-${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
  const tab: LiveShareLayoutTab = {
    tabId,
    kind: 'file',
    fileRootId: file.fileRootId,
    relativePath: file.relativePath,
    dirty: false,
  };
  useLiveShareFollowStore.setState((state) => ({
    tabs: {
      ...state.tabs,
      [grantId]: { ...state.tabs[grantId], [tabId]: tab },
    },
  }));
  store.addTab(key, groupId, 'file-diff', {
    panelId: tabId,
    instance: { fileTabId: tabId, filePath: file.relativePath },
  });
}

export function setLiveShareFollowing(
  grantId: string,
  following: boolean,
): void {
  const state = useLiveShareFollowStore.getState();
  if (state.following[grantId] === following) return;
  useLiveShareFollowStore.setState({
    following: { ...state.following, [grantId]: following },
  });
  void window.api.liveShare.viewer({ type: 'follow', grantId, following });
}

/**
 * How each mounted grid follows the owner again: the viewer's bar asks
 * through these, since only the grid knows its size (CAN-10560).
 */
const followHandlers = new Map<string, () => void>();

/** The grid registers how to follow again; returns the cleanup. */
export function registerLiveShareFollowHandler(
  grantId: string,
  handler: () => void,
): () => void {
  followHandlers.set(grantId, handler);
  return (): void => {
    if (followHandlers.get(grantId) === handler) followHandlers.delete(grantId);
  };
}

/** Applies the owner's layout and follows again, when a grid is mounted. */
export function followLiveShareOwner(grantId: string): void {
  followHandlers.get(grantId)?.();
}

/** The view closed: its layout and follow state go. */
export function disposeLiveShareFollow(grantId: string): void {
  applied.delete(grantId);
  usePanelLayoutStore.getState().disposeLayout(liveShareLayoutKey(grantId));
  useLiveShareFollowStore.setState((state) => ({
    following: without(state.following, grantId),
    latest: without(state.latest, grantId),
    tabs: without(state.tabs, grantId),
  }));
}

function without<T>(
  record: Readonly<Record<string, T>>,
  key: string,
): Record<string, T> {
  return Object.fromEntries(
    Object.entries(record).filter(([entry]) => entry !== key),
  );
}
