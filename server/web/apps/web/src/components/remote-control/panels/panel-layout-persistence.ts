'use client';

/**
 * Web panel-layout persistence (D1): layouts are browser-local, scoped by the
 * paired portal session, workspace, and worktree local ids. Reads always pass
 * through the protocol migration boundary; malformed, obsolete, or unsupported
 * panel kinds therefore fall back to the web default instead of entering the
 * shared store.
 *
 * L3 web exclusions are deliberate: there are no auxiliary windows, browser
 * hosts, or share/export persistence concerns here. Usage panels use the
 * same instance-bound layout persistence as the other supported panels.
 * The bridge only restores the main layout and debounces its record/size
 * revisions for 500 ms. No browser global is read at module scope.
 */
import {
  migratePanelLayout,
  type SerializablePanelLayoutFile,
} from '@canopy/protocol';
import {
  CODE_ONLY_ACTIVITY_SECTION_IDS,
  isActivitySectionVisibleForTarget,
  type ActivityWorkspaceType,
} from '@canopy/app-state';
import {
  createNamedPanelLayouts,
  type NamedPanelLayouts,
  getPanelLayoutViewModel,
  usePanelLayoutStore,
  type DefaultLayoutDescriptor,
  type WorktreePanelLayout,
} from '@canopy/ui-app/panel-layout-store';

export interface PanelLayoutStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  /**
   * Required, matching `remote-control-selection-persistence.ts`. It is what lets a
   * RELEASED auto-collapse marker be deleted rather than parked as `'0'`.
   *
   * That covers only the released case, deliberately: a scope still holding an
   * `'auto'` or `'manual'` decision has to keep its row, because dropping it is
   * what re-collapses a rail the user expanded. Those rows accumulate one per
   * session/workspace/worktree exactly as the layout key beside them does, and
   * a real eviction policy belongs with that key, covering both prefixes.
   *
   * `localStorage` satisfies this for free; injected doubles implement it in
   * two lines.
   */
  removeItem(key: string): void;
}

export interface RemoteControlPanelLayoutScope {
  readonly sessionId: string;
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
}

const KEY_PREFIX = 'canopy:portal:panel-layout:v1:';
export const PANEL_LAYOUT_SAVE_DEBOUNCE_MS = 500;

export const REMOTE_CONTROL_DEFAULT_PANEL_LAYOUT: DefaultLayoutDescriptor = {
  orientation: 'horizontal',
  groups: [
    {
      kind: 'chat',
      groupId: 'group-chat',
      panelId: 'panel-chat',
      instance: { chatTabId: 'current' },
      size: 864,
    },
    {
      kind: 'activity-section',
      groupId: 'group-activity',
      panelId: 'panel-activity',
      size: 336,
    },
  ],
  containerSize: { width: 1200, height: 800 },
};

export function remoteControlPanelLayoutStorageKey(
  scope: RemoteControlPanelLayoutScope,
): string {
  return `${KEY_PREFIX}${scope.sessionId}:${scope.workspaceLocalId}:${scope.worktreeLocalId}`;
}

const AUTO_COLLAPSE_KEY_PREFIX = 'canopy:portal:activity-auto-collapse:v1:';

/**
 * Storage key for the "the Activity rail already made its one automatic
 * collapse decision here" marker.
 *
 * A marker is needed at all because the collapse PERSISTS: `serializeLayout`
 * writes `collapsed` and `restoreLayout` replays it, so a purely in-memory
 * latch (desktop's model) would re-collapse the rail on the next visit after
 * the user deliberately expanded it. Scoped exactly like the layout it
 * accompanies, so a different session/workspace/worktree gets its own answer.
 */
export function remoteControlActivityAutoCollapseStorageKey(
  scope: RemoteControlPanelLayoutScope,
): string {
  return `${AUTO_COLLAPSE_KEY_PREFIX}${scope.sessionId}:${scope.workspaceLocalId}:${scope.worktreeLocalId}`;
}

/**
 * Whose collapse the Activity rail is currently sitting in.
 *
 * The distinction is load-bearing, not bookkeeping. The rail auto-collapses
 * only BECAUSE it is empty, so content arriving invalidates the reason and the
 * collapse should be undone — but the marker is also written when the rail was
 * found already collapsed, and that collapse belongs to the USER. Undoing that
 * one would fight them in the opposite direction, so the two cases have to be
 * distinguishable before the release path can safely expand anything.
 *
 * - `none` — no decision recorded; the rail may still earn an auto-collapse.
 * - `auto` — this session's effect collapsed it. Ours to undo.
 * - `manual` — it was already collapsed when the effect looked. Never undone.
 */
export type RemoteControlActivityAutoCollapseState = 'none' | 'auto' | 'manual';

/**
 * Mirrors the persisted marker in memory so a storage that cannot be written
 * degrades to desktop's in-memory-latch behaviour (one collapse per page
 * session) instead of re-collapsing the rail on every render.
 *
 * The layout writers alongside this one degrade to "layout not persisted",
 * which costs the user nothing within a visit. This marker is different: it is
 * the ONLY thing that makes the collapse one-shot, so when the write is
 * swallowed — Safari private browsing, quota, storage blocked by policy — the
 * empty branch reads `none` again on the next `layoutSizeRevision` bump and
 * undoes the user's manual expand, over and over.
 *
 * Strictly a fallback, never a cache: {@link readRemoteControlActivityAutoCollapse}
 * consults it only when storage yields no value, so a marker released by
 * another tab still wins and this cannot shadow real persisted state.
 */
const activityAutoCollapseMemory = new Map<
  string,
  Exclude<RemoteControlActivityAutoCollapseState, 'none'>
>();

/** Test seam: drops the in-memory marker mirror. */
export function resetRemoteControlActivityAutoCollapseMemory(): void {
  activityAutoCollapseMemory.clear();
}

/** Which collapse decision, if any, has been recorded for this scope. */
export function readRemoteControlActivityAutoCollapse(
  scope: RemoteControlPanelLayoutScope,
  storage: PanelLayoutStorage | null = browserStorage(),
): RemoteControlActivityAutoCollapseState {
  const key = remoteControlActivityAutoCollapseStorageKey(scope);
  if (storage) {
    try {
      const raw = storage.getItem(key);
      if (raw === '1') return 'auto';
      if (raw === '2') return 'manual';
    } catch {
      // Fall through to the mirror; an unreadable store is not an answer.
    }
  }
  return activityAutoCollapseMemory.get(key) ?? 'none';
}

/**
 * Records the collapse decision for this scope, or releases it with `none`
 * because the rail gained content and has earned a fresh opportunity should it
 * ever empty again.
 */
export function writeRemoteControlActivityAutoCollapse(
  scope: RemoteControlPanelLayoutScope,
  state: RemoteControlActivityAutoCollapseState,
  storage: PanelLayoutStorage | null = browserStorage(),
): void {
  const key = remoteControlActivityAutoCollapseStorageKey(scope);
  // A release always clears the mirror, whether or not the store accepts the
  // removal — otherwise a rail that regained content could never earn a fresh
  // collapse after emptying again.
  if (state === 'none') {
    activityAutoCollapseMemory.delete(key);
  }
  if (storage) {
    try {
      if (state === 'none') {
        // Released markers carry no information — '0' and an absent key read
        // identically through `readRemoteControlActivityAutoCollapse` — so drop the
        // row rather than leaving one behind for every scope the rail saw.
        storage.removeItem(key);
      } else {
        storage.setItem(key, state === 'auto' ? '1' : '2');
        // The store now holds the answer, so drop any mirror entry a previous
        // failed write left behind. Keeping it would let a stale value shadow
        // a release performed by another tab.
        activityAutoCollapseMemory.delete(key);
      }
      return;
    } catch {
      // Browser-local layout persistence is best effort; fall through.
    }
  }
  // Only reached when the store is absent or refused the write. The mirror is
  // the sole remaining record of the decision, and without it the rail's empty
  // branch would re-collapse the group on the next revision bump.
  if (state !== 'none') activityAutoCollapseMemory.set(key, state);
}

/**
 * The IN-MEMORY layout-store key for a portal scope. Session identity is part
 * of the key on purpose: the layout store is module-scoped and layouts are
 * not disposed on unmount, so a re-pair to a different session with the same
 * workspace/worktree local ids must NOT silently reuse (and then persist)
 * the previous session's in-memory layout under the new session's storage
 * key. Layout keys are opaque strings to the shared store, so the
 * `sessionId:` prefix is free. Every grid/shell consumer must derive the key
 * through this helper.
 */
export function remoteControlPanelWorktreeKey(
  scope: RemoteControlPanelLayoutScope,
): string {
  return `${scope.sessionId}:${scope.workspaceLocalId}/${scope.worktreeLocalId}`;
}

/** The `projectId` half of {@link remoteControlPanelWorktreeKey} for grid props. */
export function remoteControlPanelProjectId(
  scope: RemoteControlPanelLayoutScope,
): string {
  return `${scope.sessionId}:${scope.workspaceLocalId}`;
}

function browserStorage(): PanelLayoutStorage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readRemoteControlPanelLayout(
  scope: RemoteControlPanelLayoutScope,
  storage: PanelLayoutStorage | null = browserStorage(),
): SerializablePanelLayoutFile | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(remoteControlPanelLayoutStorageKey(scope));
    if (!raw) return null;
    const decoded: unknown = JSON.parse(raw);
    return migratePanelLayout(decoded);
  } catch {
    return null;
  }
}

export function createRemoteControlPanelLayoutPersistence(
  scope: RemoteControlPanelLayoutScope,
  storage: PanelLayoutStorage | null = browserStorage(),
  workspaceType?: ActivityWorkspaceType,
  activitySectionIds?: readonly string[],
  taskSummary?: boolean,
): {
  ensureLayout: (worktreeKey: string) => Promise<void>;
  subscribe: (worktreeKey: string) => () => void;
  hasSavedLayout: () => boolean;
  named: NamedPanelLayouts;
  saveCurrentLayout: (
    worktreeKey: string,
    name: string,
  ) => ReturnType<NamedPanelLayouts['add']>;
  applyLayout: (
    worktreeKey: string,
    target: 'saved' | 'initial' | { readonly id: string },
  ) => boolean;
} {
  const liveKey = remoteControlPanelLayoutStorageKey(scope);
  // Autosave, including pagehide, must never overwrite a manual save.
  const savedKey = `canopy:portal:saved-panel-layout:v1:${scope.sessionId}:${scope.workspaceLocalId}:${scope.worktreeLocalId}`;
  const named = createNamedPanelLayouts(savedKey + ':named', () => storage);
  const saveLayout = (worktreeKey: string): boolean => {
    if (!storage) return false;
    const file = usePanelLayoutStore
      .getState()
      .serializeLayout(worktreeKey, { forPersistence: true });
    if (file === null) return false;
    try {
      storage.setItem(liveKey, JSON.stringify(file));
      return true;
    } catch {
      return false;
    }
  };

  const readSavedLayout = (): SerializablePanelLayoutFile | null => {
    if (!storage) return null;
    const raw = storage.getItem(savedKey);
    if (raw === null) return null;
    try {
      return migratePanelLayout(JSON.parse(raw));
    } catch {
      // Let the user replace a malformed snapshot without disturbing the live grid.
      return null;
    }
  };

  const sanitizeHiddenActivityCards = (worktreeKey: string): boolean => {
    const restored = getPanelLayoutViewModel(worktreeKey);
    const store = usePanelLayoutStore.getState();
    let removedHiddenCard = false;
    for (const group of restored?.groups ?? []) {
      const hiddenPanelIds = group.tabs
        .filter(
          (tab) =>
            tab.kind === 'activity-card' &&
            !isActivitySectionVisibleForTarget(
              tab.instance?.sectionId ?? '',
              workspaceType,
              { activitySectionIds, taskSummary },
            ),
        )
        .map((tab) => tab.panelId);
      if (hiddenPanelIds.length === 0) continue;
      store.closeTabs(worktreeKey, group.groupId, hiddenPanelIds);
      removedHiddenCard = true;
    }
    return removedHiddenCard;
  };

  /**
   * A restored `file-diff` tab has no selection to render: the shell keeps a
   * single live `codeSelection` in memory, so after a reload the pane could
   * only show "The selected file is no longer available." Close it instead;
   * the user reopens the file from Files in one click.
   */
  const closeStaleFileTabs = (worktreeKey: string): boolean => {
    const restored = getPanelLayoutViewModel(worktreeKey);
    const store = usePanelLayoutStore.getState();
    let removed = false;
    for (const group of restored?.groups ?? []) {
      const filePanelIds = group.tabs
        .filter((tab) => tab.kind === 'file-diff')
        .map((tab) => tab.panelId);
      if (filePanelIds.length === 0) continue;
      for (const panelId of filePanelIds) {
        store.closeTab(worktreeKey, group.groupId, panelId);
      }
      const remaining = getPanelLayoutViewModel(worktreeKey);
      const staleRemain = (remaining?.groups ?? []).some((candidate) =>
        candidate.tabs.some((tab) => filePanelIds.includes(tab.panelId)),
      );
      if (staleRemain) {
        // Fixed topology cannot remove the last tab in a required group.
        // Reset this exceptional stale-only layout to the usable web default.
        store.disposeLayout(worktreeKey);
        store.initializeLayout(
          worktreeKey,
          REMOTE_CONTROL_DEFAULT_PANEL_LAYOUT,
        );
        store.focusGroup(worktreeKey, 'group-chat');
        return true;
      }
      removed = true;
    }
    if (
      removed &&
      !(getPanelLayoutViewModel(worktreeKey)?.groups ?? []).some(
        (group) => group.tabs.length > 0,
      )
    ) {
      store.disposeLayout(worktreeKey);
      store.initializeLayout(worktreeKey, REMOTE_CONTROL_DEFAULT_PANEL_LAYOUT);
      store.focusGroup(worktreeKey, 'group-chat');
    }
    return removed;
  };

  /**
   * Collapses the Activity rail in a FRESH cloud layout, before the grid's
   * first paint.
   *
   * Without this the rail was painted open at its full 336px and snapped shut
   * a network round trip later. The ordering is structural rather than
   * incidental: on the grid `resolveAttachments` is false, so the only thing
   * that resolves the attachment count is the Attachments body mounting
   * INSIDE the rail whose fate is being decided — the rail had to be visible
   * in order to discover that it should be hidden, and `if (!resolved) return`
   * held the collapse until the request came back.
   *
   * Seeding is safe only for a target whose rail is structurally empty on
   * first use: one that shows none of the code-only sections, because its
   * workspace type hides them (Cowork) or its client's
   * `activitySectionIds` allowlist omits them (a cloud repository project,
   * REG-3022). A fresh layout there has no terminals or worktree summary.
   * Terminals open as panel tabs and the rail treats its Terminals section as
   * visible without counting it as content. Attachments remain the single
   * unknown, with empty the common answer. A target that shows changed files,
   * a pull request, plans, scripts or hooks is deliberately excluded: it fills
   * with them, so seeding it collapsed would hide content the user is about
   * to receive. Read from the type and the capability, never the host.
   *
   * The marker is written as `auto` rather than left at `none`, and that is
   * load-bearing, not bookkeeping: the expand branch is gated on
   * `decision === 'auto'`, so a seeded collapse carrying no marker could never
   * be undone, and a cloud chat that DOES have attachments would sit with
   * content behind a permanently shut rail. Recording it as ours is also the
   * honest description — this collapse is not the user's.
   *
   * Runs only on the default-layout path, so a restored layout is never
   * re-seeded and a rail the user expanded on a previous visit stays open.
   */
  const seedCollapsedCloudActivityRail = (
    worktreeKey: string,
    store: ReturnType<typeof usePanelLayoutStore.getState>,
  ): void => {
    const showsCodeOnlySection = CODE_ONLY_ACTIVITY_SECTION_IDS.some(
      (sectionId) =>
        isActivitySectionVisibleForTarget(sectionId, workspaceType, {
          activitySectionIds,
        }),
    );
    if (showsCodeOnlySection) return;
    if (!store.collapseGroup(worktreeKey, 'group-activity')) return;
    writeRemoteControlActivityAutoCollapse(scope, 'auto', storage);
  };

  const ensureLayout = async (worktreeKey: string): Promise<void> => {
    const store = usePanelLayoutStore.getState();
    if (getPanelLayoutViewModel(worktreeKey) !== null) {
      if (sanitizeHiddenActivityCards(worktreeKey)) saveLayout(worktreeKey);
      return;
    }
    const persisted = readRemoteControlPanelLayout(scope, storage);
    if (persisted !== null && store.restoreLayout(worktreeKey, persisted)) {
      const closedFiles = closeStaleFileTabs(worktreeKey);
      if (sanitizeHiddenActivityCards(worktreeKey) || closedFiles) {
        saveLayout(worktreeKey);
      }
      return;
    }
    store.initializeLayout(worktreeKey, REMOTE_CONTROL_DEFAULT_PANEL_LAYOUT);
    store.focusGroup(worktreeKey, 'group-chat');
    seedCollapsedCloudActivityRail(worktreeKey, store);
  };

  const subscribe = (worktreeKey: string): (() => void) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = (): void => {
      if (timer === undefined) return;
      clearTimeout(timer);
      timer = undefined;
      saveLayout(worktreeKey);
    };
    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'hidden') flush();
    };
    // Reload does not reliably unmount React before navigation.
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', onVisibilityChange);
    let previousLayout: WorktreePanelLayout | undefined =
      usePanelLayoutStore.getState().layouts[worktreeKey];
    let previousSizeRevision =
      usePanelLayoutStore.getState().layoutSizeRevisions[worktreeKey];
    const unsubscribe = usePanelLayoutStore.subscribe((next): void => {
      const layout = next.layouts[worktreeKey];
      const sizeRevision = next.layoutSizeRevisions[worktreeKey];
      if (layout === previousLayout && sizeRevision === previousSizeRevision) {
        return;
      }
      previousLayout = layout;
      previousSizeRevision = sizeRevision;
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout((): void => {
        timer = undefined;
        saveLayout(worktreeKey);
      }, PANEL_LAYOUT_SAVE_DEBOUNCE_MS);
    });
    return (): void => {
      unsubscribe();
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      // Navigating within the app also flushes pending layout changes.
      flush();
    };
  };

  const applyLayout = (
    worktreeKey: string,
    target: 'saved' | 'initial' | { readonly id: string },
  ): boolean => {
    const store = usePanelLayoutStore.getState();
    if (!store.layouts[worktreeKey]) return false;
    if (target !== 'initial') {
      const file =
        target === 'saved'
          ? readSavedLayout()
          : migratePanelLayout(named.load(target.id));
      if (!file || !store.restoreLayout(worktreeKey, file)) return false;
      closeStaleFileTabs(worktreeKey);
      sanitizeHiddenActivityCards(worktreeKey);
    } else {
      store.disposeLayout(worktreeKey);
      store.initializeLayout(worktreeKey, REMOTE_CONTROL_DEFAULT_PANEL_LAYOUT);
      store.focusGroup(worktreeKey, 'group-chat');
      seedCollapsedCloudActivityRail(worktreeKey, store);
    }
    return true;
  };

  return {
    ensureLayout,
    subscribe,
    hasSavedLayout: () => readSavedLayout() !== null,
    named,
    saveCurrentLayout: (key, name) =>
      named.add(name, usePanelLayoutStore.getState().serializeLayout(key)),
    applyLayout,
  };
}
