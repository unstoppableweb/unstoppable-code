import { createHash } from 'node:crypto';
import {
  LIVE_SHARE_LAYOUT_MAX_NODES,
  LIVE_SHARE_LAYOUT_MAX_TABS,
  liveShareOwnerLayoutSize,
  type LiveShareHostScope,
  type LiveShareLayout,
  type LiveShareLayoutNode,
  type LiveShareLayoutTab,
  type LiveShareOwnerLayout,
  type LiveShareOwnerLayoutNode,
  type LiveShareOwnerLayoutTab,
} from '@canopy/protocol/canopy-core';
import {
  classifyLiveShareBrowserUrl,
  pruneLiveShareLayout,
} from '@canopy/protocol/live-share';
import type { LiveShareFileScope } from './file-scope';

export const LIVE_SHARE_LAYOUT_EMIT_INTERVAL_MS = 250;

export interface LiveShareLayoutHub {
  publish(
    lookup: () => Promise<LiveShareHostScope | null>,
    layout: LiveShareOwnerLayout,
  ): Promise<boolean>;
  forget(projectId: string, entryId: string): void;
  forgetShare(shareId: string): void;
  reviveShare(shareId: string): void;
  watch(
    shareId: string,
    onLayout: (layout: LiveShareLayout) => void,
  ): () => void;
}

interface ShareLayout {
  projectId: string;
  entryId: string;
  revision: number;
  queue: Promise<void>;
  generation: number;
  signature: string;
  latest: LiveShareLayout | null;
  pending: LiveShareLayout | null;
  timer: ReturnType<typeof setTimeout> | null;
  lastEmitAt: number;
  readonly watchers: Set<(layout: LiveShareLayout) => void>;
}

function hashedId(shareId: string, kind: string, id: string): string {
  return createHash('sha256')
    .update(`${shareId}\0${kind}\0${id}`)
    .digest('base64url')
    .slice(0, 22);
}

export function createLiveShareLayoutHub(options: {
  readonly files: Pick<LiveShareFileScope, 'locate'>;
  readonly now?: () => number;
  readonly emitIntervalMs?: number;
}): LiveShareLayoutHub {
  const shares = new Map<string, ShareLayout>();
  const ended = new Set<string>();
  const now = options.now ?? Date.now;
  const interval = options.emitIntervalMs ?? LIVE_SHARE_LAYOUT_EMIT_INTERVAL_MS;

  const lookups = new Set<Set<string>>();
  const invalidate = (shareId: string): void => {
    for (const invalidated of lookups) invalidated.add(shareId);
  };

  const stateFor = (shareId: string): ShareLayout => {
    const existing = shares.get(shareId);
    if (existing) return existing;
    const created: ShareLayout = {
      projectId: '',
      entryId: '',
      revision: 0,
      queue: Promise.resolve(),
      generation: 0,
      signature: '',
      latest: null,
      pending: null,
      timer: null,
      lastEmitAt: 0,
      watchers: new Set(),
    };
    shares.set(shareId, created);
    return created;
  };

  const clear = (shareId: string, state: ShareLayout): void => {
    state.generation += 1;
    if (state.timer !== null) clearTimeout(state.timer);
    state.timer = null;
    state.pending = null;
    state.latest = null;
    state.signature = '';
    if (state.watchers.size === 0 && shares.get(shareId) === state)
      shares.delete(shareId);
  };

  const emit = (state: ShareLayout, layout: LiveShareLayout): void => {
    state.latest = layout;
    state.lastEmitAt = now();
    for (const watcher of Array.from(state.watchers)) watcher(layout);
  };

  const projectTab = async (
    scope: LiveShareHostScope,
    tab: LiveShareOwnerLayoutTab,
  ): Promise<LiveShareLayoutTab | null> => {
    const tabId = hashedId(scope.shareId, 'tab', tab.panelId);
    switch (tab.kind) {
      case 'chat':
        return { tabId, kind: 'chat', chatId: tab.chatId };
      case 'file-explorer':
        return { tabId, kind: 'file-explorer' };
      case 'file': {
        const located = await options.files
          .locate(scope, tab.path)
          .catch(() => null);
        if (located === null) return null;
        return {
          tabId,
          kind: 'file',
          ...located,
          ...(tab.viewMode !== undefined && { viewMode: tab.viewMode }),
          dirty: tab.dirty,
        };
      }
      case 'browser': {
        const target = classifyLiveShareBrowserUrl(tab.url);
        if (target === null) return null;
        if (target.kind !== 'file') return { tabId, kind: 'browser', target };
        const located = await options.files
          .locate(scope, target.path)
          .catch(() => null);
        return located === null
          ? null
          : { tabId, kind: 'browser', target: { kind: 'file', ...located } };
      }
    }
  };

  const projectNode = async (
    scope: LiveShareHostScope,
    node: LiveShareOwnerLayoutNode,
  ): Promise<LiveShareLayoutNode> => {
    if (node.type === 'branch')
      return {
        type: 'branch',
        children: await Promise.all(
          node.children.map((child) => projectNode(scope, child)),
        ),
        size: node.size,
      };
    const tabs: LiveShareLayoutTab[] = [];
    let activeTabId: string | null = null;
    for (const tab of node.tabs) {
      const projected = await projectTab(scope, tab);
      if (projected === null) continue;
      tabs.push(projected);
      if (tab.panelId === node.activePanelId) activeTabId = projected.tabId;
    }
    return {
      type: 'leaf',
      groupId: hashedId(scope.shareId, 'group', node.groupId),
      tabs,
      activeTabId,
      size: node.size,
    };
  };

  const publishNow = async (
    scope: LiveShareHostScope,
    layout: LiveShareOwnerLayout,
    state: ShareLayout,
    generation: number,
  ): Promise<void> => {
    const size = liveShareOwnerLayoutSize(layout.root);
    if (
      size.nodes > LIVE_SHARE_LAYOUT_MAX_NODES ||
      size.tabs > LIVE_SHARE_LAYOUT_MAX_TABS
    )
      return;
    const group = (id: string | null): string | null =>
      id === null ? null : hashedId(scope.shareId, 'group', id);
    const projected = pruneLiveShareLayout(
      {
        revision: 1,
        root: await projectNode(scope, layout.root),
        orientation: layout.orientation,
        activeGroupId: group(layout.activeGroupId),
        maximizedGroupId: group(layout.maximizedGroupId),
        ...(layout.context !== undefined && { context: layout.context }),
      },
      () => true,
    );
    if (
      shares.get(scope.shareId) !== state ||
      state.generation !== generation ||
      ended.has(scope.shareId)
    )
      return;
    state.projectId = scope.projectId;
    state.entryId = scope.entryId;
    const signature = JSON.stringify({ ...projected, revision: 0 });
    if (signature === state.signature) return;
    state.signature = signature;
    state.revision += 1;
    const next: LiveShareLayout = { ...projected, revision: state.revision };
    const wait = state.lastEmitAt + interval - now();
    if (wait <= 0 && state.timer === null) {
      emit(state, next);
      return;
    }
    state.pending = next;
    state.latest = next;
    if (state.timer !== null) return;
    state.timer = setTimeout(
      () => {
        state.timer = null;
        const pending = state.pending;
        state.pending = null;
        if (pending !== null) emit(state, pending);
      },
      Math.max(0, wait),
    );
    state.timer.unref?.();
  };

  return {
    publish: async (lookup, layout) => {
      const invalidated = new Set<string>();
      lookups.add(invalidated);
      let scope: LiveShareHostScope | null;
      try {
        scope = await lookup();
      } finally {
        lookups.delete(invalidated);
      }
      if (!scope || ended.has(scope.shareId) || invalidated.has(scope.shareId))
        return false;
      const state = stateFor(scope.shareId);
      const generation = state.generation;
      const run = state.queue.then(() =>
        publishNow(scope, layout, state, generation),
      );
      state.queue = run.catch(() => undefined);
      await run;
      return (
        shares.get(scope.shareId) === state && state.generation === generation
      );
    },
    forget: (projectId, entryId) => {
      for (const [shareId, state] of Array.from(shares))
        if (state.projectId === projectId && state.entryId === entryId)
          clear(shareId, state);
    },
    forgetShare: (shareId) => {
      invalidate(shareId);
      ended.add(shareId);
      if (ended.size > 1_024)
        for (const old of ended) {
          ended.delete(old);
          break;
        }
      const state = shares.get(shareId);
      if (state) clear(shareId, state);
    },
    reviveShare: (shareId) => {
      ended.delete(shareId);
    },
    watch: (shareId, onLayout) => {
      const state = stateFor(shareId);
      state.watchers.add(onLayout);
      if (state.latest !== null) onLayout(state.latest);
      return (): void => {
        if (
          !state.watchers.delete(onLayout) ||
          state.watchers.size > 0 ||
          shares.get(shareId) !== state
        )
          return;
        invalidate(shareId);
        state.generation += 1;
        if (state.latest === null) {
          shares.delete(shareId);
          return;
        }
        if (state.timer !== null) clearTimeout(state.timer);
        state.timer = null;
        state.pending = null;
        const replay = pruneLiveShareLayout(
          state.latest,
          (tab) => tab.kind !== 'browser',
        );
        const signature = JSON.stringify({ ...replay, revision: 0 });
        if (signature !== state.signature) {
          state.signature = signature;
          state.revision += 1;
          state.latest = { ...replay, revision: state.revision };
        }
      };
    },
  };
}
