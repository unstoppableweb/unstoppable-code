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

/*
 * The shared entry's layout as viewers follow it (CAN-10565,
 * docs/live-share.md). The owner's window publishes its main window layout;
 * this keeps, per share and in memory only, the latest projection of it that
 * live share serves, and hands each new one to the share's open watches.
 *
 * The projection keeps chats, saved files a viewer may read (as a content
 * root and a relative path), the file explorer and followed browser pages
 * (`classifyLiveShareBrowserUrl`), and the entry's context row; everything
 * else is left out, and a group left empty goes. Ids are hashed with the share, so a viewer learns no
 * panel or group id of the owner's.
 */

/** Publishes for one share are sent at most this often; the last one wins. */
export const LIVE_SHARE_LAYOUT_EMIT_INTERVAL_MS = 250;

export interface LiveShareLayoutHub {
  /**
   * Resolves the share and sends its layout to its watches, unless
   * it is the same as the last one.
   */
  publish(
    lookup: () => Promise<LiveShareHostScope | null>,
    layout: LiveShareOwnerLayout,
  ): Promise<boolean>;
  /** Forgets an entry that is no longer shared. */
  forget(projectId: string, entryId: string): void;
  /** Forgets a share that ended or was removed. */
  forgetShare(shareId: string): void;
  /**
   * The share is on the host list again under the same id (a re-share
   * after a failed web delete): its layout may be kept again, from scratch.
   */
  reviveShare(shareId: string): void;
  /** The share's latest layout now, and each one after; returns the stop. */
  watch(
    shareId: string,
    onLayout: (layout: LiveShareLayout) => void,
  ): () => void;
}

/**
 * One share's followed layout. One object per share for its life in the
 * hub, updated in place, so a watch and a publish always share it.
 */
interface ShareLayout {
  /** The entry it was last published for; empty until the first publish. */
  projectId: string;
  entryId: string;
  revision: number;
  /**
   * Publishes for the share, one after another: each projects its files
   * before it takes a revision, so an earlier publish can't land after a
   * later one.
   */
  queue: Promise<void>;
  /** Bumped when the layout is forgotten: a publish from before keeps nothing. */
  generation: number;
  /** The last projection, its revision aside, to skip a publish that changes nothing. */
  signature: string;
  latest: LiveShareLayout | null;
  /** A projection waiting for the emit interval, if any. */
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
  /** Shares that ended or were removed: no layout is kept until `share.put` puts them back. */
  const ended = new Set<string>();
  const now = options.now ?? Date.now;
  const interval = options.emitIntervalMs ?? LIVE_SHARE_LAYOUT_EMIT_INTERVAL_MS;

  // The share id isn't known until the grant lookup returns. Remember
  // invalidations only for the lifetime of those outstanding lookups.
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
    // Kept while watched, so a revision keeps growing for its watchers.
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
    // A layout past the bounds isn't followed; the last one stays.
    if (
      size.nodes > LIVE_SHARE_LAYOUT_MAX_NODES ||
      size.tabs > LIVE_SHARE_LAYOUT_MAX_TABS
    )
      return;
    const group = (id: string | null): string | null =>
      id === null ? null : hashedId(scope.shareId, 'group', id);
    // Empty groups go after projection; the root may then be empty too.
    const projected = pruneLiveShareLayout(
      {
        revision: 1,
        root: await projectNode(scope, layout.root),
        orientation: layout.orientation,
        activeGroupId: group(layout.activeGroupId),
        maximizedGroupId: group(layout.maximizedGroupId),
        // The context row (CAN-10739): facts of the row only, as the schema
        // admits them; main passes it on only to viewers that asked for it.
        ...(layout.context !== undefined && { context: layout.context }),
      },
      () => true,
    );
    // Forgotten while it waited or projected: nothing is kept for it.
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
    // Until the trailing send, a watch that opens gets the newest one.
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
      // Bounded: a few shares end per run; the oldest are dropped first.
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
      // Watched before the owner's first publish: the publish fills it.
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
        // A new watch can open before the owner's withdrawal arrives.
        // Never replay pages from the previous session, including from
        // a projection in flight or an emit waiting on the throttle.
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
