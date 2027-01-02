'use client';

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
import { reportWebAppError } from '@/lib/web-app-error';

export interface PanelLayoutStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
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

const FILES_ONLY_PANEL_LAYOUT: DefaultLayoutDescriptor = {
  orientation: 'horizontal',
  groups: [
    {
      kind: 'file-explorer',
      groupId: 'group-files',
      panelId: 'panel-files',
      size: 1200,
    },
  ],
  containerSize: { width: 1200, height: 800 },
};

const FILES_AND_CHATS_PANEL_LAYOUT: DefaultLayoutDescriptor = {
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
      kind: 'file-explorer',
      groupId: 'group-files',
      panelId: 'panel-files',
      size: 336,
    },
  ],
  containerSize: { width: 1200, height: 800 },
};

const filesOnlyLayouts = new Map<string, string>();

export function remoteControlPanelLayoutStorageKey(
  scope: RemoteControlPanelLayoutScope,
): string {
  return `${KEY_PREFIX}${scope.sessionId}:${scope.workspaceLocalId}:${scope.worktreeLocalId}`;
}

const AUTO_COLLAPSE_KEY_PREFIX = 'canopy:portal:activity-auto-collapse:v1:';

export function remoteControlActivityAutoCollapseStorageKey(
  scope: RemoteControlPanelLayoutScope,
): string {
  return `${AUTO_COLLAPSE_KEY_PREFIX}${scope.sessionId}:${scope.workspaceLocalId}:${scope.worktreeLocalId}`;
}

export type RemoteControlActivityAutoCollapseState = 'none' | 'auto' | 'manual';

const activityAutoCollapseMemory = new Map<
  string,
  Exclude<RemoteControlActivityAutoCollapseState, 'none'>
>();

export function resetRemoteControlActivityAutoCollapseMemory(): void {
  activityAutoCollapseMemory.clear();
}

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
    } catch {}
  }
  return activityAutoCollapseMemory.get(key) ?? 'none';
}

export function writeRemoteControlActivityAutoCollapse(
  scope: RemoteControlPanelLayoutScope,
  state: RemoteControlActivityAutoCollapseState,
  storage: PanelLayoutStorage | null = browserStorage(),
): void {
  const key = remoteControlActivityAutoCollapseStorageKey(scope);
  if (state === 'none') {
    activityAutoCollapseMemory.delete(key);
  }
  if (storage) {
    try {
      if (state === 'none') {
        storage.removeItem(key);
      } else {
        storage.setItem(key, state === 'auto' ? '1' : '2');
        activityAutoCollapseMemory.delete(key);
      }
      return;
    } catch {}
  }
  if (state !== 'none') activityAutoCollapseMemory.set(key, state);
}

export function remoteControlPanelWorktreeKey(
  scope: RemoteControlPanelLayoutScope,
): string {
  return `${scope.sessionId}:${scope.workspaceLocalId}/${scope.worktreeLocalId}`;
}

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

const TITLE_FIELD = '"title":';

function withoutTitles(raw: string): string {
  if (!raw.includes(TITLE_FIELD)) return raw;
  return JSON.stringify(JSON.parse(raw), (name, value: unknown) =>
    name === 'title' ? undefined : value,
  );
}

function removeSavedTitles(storage: PanelLayoutStorage, key: string): void {
  try {
    const raw = storage.getItem(key);
    if (!raw?.includes(TITLE_FIELD)) return;
    storage.removeItem(key);
    storage.setItem(key, withoutTitles(raw));
  } catch {
    reportWebAppError(
      new Error('Could not remove the titles from a saved panel layout.'),
    );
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
  worktreeScope: RemoteControlPanelLayoutScope,
  layoutStorage: PanelLayoutStorage | null = browserStorage(),
  workspaceType?: ActivityWorkspaceType,
  activitySectionIds?: readonly string[],
  taskSummary?: boolean,
  filesOnly = false,
  pairedChats = false,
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
  const mode = !filesOnly
    ? undefined
    : pairedChats
      ? 'files-and-chats'
      : 'files-only';
  const storage =
    mode === undefined || layoutStorage === null
      ? layoutStorage
      : {
          getItem: (key: string) => layoutStorage.getItem(key),
          setItem: (key: string, value: string) =>
            layoutStorage.setItem(key, withoutTitles(value)),
          removeItem: (key: string) => layoutStorage.removeItem(key),
        };
  const scope =
    mode === undefined
      ? worktreeScope
      : {
          ...worktreeScope,
          worktreeLocalId: `${worktreeScope.worktreeLocalId}:${mode}`,
        };
  const liveKey = remoteControlPanelLayoutStorageKey(scope);
  const savedKey = `canopy:portal:saved-panel-layout:v1:${scope.sessionId}:${scope.workspaceLocalId}:${scope.worktreeLocalId}`;
  const initializeDefault = (worktreeKey: string): void => {
    const store = usePanelLayoutStore.getState();
    store.initializeLayout(
      worktreeKey,
      mode === undefined
        ? REMOTE_CONTROL_DEFAULT_PANEL_LAYOUT
        : mode === 'files-only'
          ? FILES_ONLY_PANEL_LAYOUT
          : FILES_AND_CHATS_PANEL_LAYOUT,
    );
    store.focusGroup(
      worktreeKey,
      mode === 'files-only' ? 'group-files' : 'group-chat',
    );
  };
  const namedKey = savedKey + ':named';
  const named = createNamedPanelLayouts(namedKey, () => storage);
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
        store.disposeLayout(worktreeKey);
        initializeDefault(worktreeKey);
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
      initializeDefault(worktreeKey);
    }
    return removed;
  };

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
    if (filesOnlyLayouts.get(worktreeKey) !== mode) {
      store.disposeLayout(worktreeKey);
      if (mode !== undefined) filesOnlyLayouts.set(worktreeKey, mode);
      else filesOnlyLayouts.delete(worktreeKey);
    }
    if (getPanelLayoutViewModel(worktreeKey) !== null) {
      if (sanitizeHiddenActivityCards(worktreeKey)) saveLayout(worktreeKey);
      return;
    }
    if (mode !== undefined && layoutStorage)
      for (const key of [liveKey, savedKey, namedKey])
        removeSavedTitles(layoutStorage, key);
    const persisted = readRemoteControlPanelLayout(scope, storage);
    if (persisted !== null && store.restoreLayout(worktreeKey, persisted)) {
      const closedFiles = closeStaleFileTabs(worktreeKey);
      if (sanitizeHiddenActivityCards(worktreeKey) || closedFiles) {
        saveLayout(worktreeKey);
      }
      return;
    }
    initializeDefault(worktreeKey);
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
      initializeDefault(worktreeKey);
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
