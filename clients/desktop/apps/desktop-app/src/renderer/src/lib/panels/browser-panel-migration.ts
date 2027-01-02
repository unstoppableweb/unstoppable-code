import type {
  BrowserSessionSnapshot,
  PersistedWorktreeBrowserStateFile,
} from '@canopy/desktop-shared/types';
import {
  ensureBrowserWorktreeHydrated,
  setBrowserHydrationRecoveryHandler,
  useBrowserStore,
  type WorktreeBrowserBucket,
} from '@/stores/browserStore';
import {
  findPanelByInstanceKey,
  getPanelInstanceKey,
  usePanelLayoutStore,
} from '@/stores/panelLayoutStore';
import { useGitHubStore } from '@/stores/githubStore';
import { readRemoteControlContext } from '@/stores/remoteControlStore';
import {
  resumePanelLayoutPersistence,
  schedulePanelLayoutSave,
  suspendPanelLayoutPersistence,
} from './persistence-bridge';
import {
  browserPanelIdFor,
  isRecoveryBrowserId,
  RECOVERY_BROWSER_ID,
} from './browser-panel-identity';

export {
  browserPanelIdFor,
  isRecoveryBrowserId,
  RECOVERY_BROWSER_ID,
} from './browser-panel-identity';

export const STALE_BROWSER_PANEL_TOAST =
  'Browser session is no longer available.';

const pendingRecoveries = new Set<string>();

function worktreeKeyOf(projectId: string, worktreeId: string): string {
  return `${projectId}/${worktreeId}`;
}

function splitWorktreeKey(worktreeKey: string): {
  projectId: string;
  worktreeId: string;
} {
  const separator = worktreeKey.indexOf('/');
  return {
    projectId: worktreeKey.slice(0, separator),
    worktreeId: worktreeKey.slice(separator + 1),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

interface RawLeaf {
  leaf: Record<string, unknown>;
  panels: unknown[];
}

function collectRawLeaves(node: unknown, out: RawLeaf[]): void {
  if (!isRecord(node)) {
    return;
  }
  if (node.type === 'leaf' && Array.isArray(node.panels)) {
    out.push({ leaf: node, panels: node.panels });
    return;
  }
  if (node.type === 'branch' && Array.isArray(node.children)) {
    for (const child of node.children) {
      collectRawLeaves(child, out);
    }
  }
}

function rawLeavesOf(rawLayout: unknown): RawLeaf[] {
  if (!isRecord(rawLayout)) {
    return [];
  }
  const grid = rawLayout.grid;
  if (!isRecord(grid)) {
    return [];
  }
  const leaves: RawLeaf[] = [];
  collectRawLeaves(grid.root, leaves);
  return leaves;
}

function isBrowserEntry(entry: unknown): entry is Record<string, unknown> {
  return isRecord(entry) && entry.kind === 'browser';
}

function boundBrowserIdOf(entry: Record<string, unknown>): string | null {
  const instance = entry.instance;
  if (!isRecord(instance)) {
    return null;
  }
  const browserId = instance.browserId;
  return typeof browserId === 'string' && browserId.trim().length > 0
    ? browserId
    : null;
}

function isLegacyBrowserPlaceholder(entry: unknown): boolean {
  return isBrowserEntry(entry) && boundBrowserIdOf(entry) === null;
}

export function rawLayoutHasLegacyBrowserPlaceholder(
  rawLayout: unknown,
): boolean {
  return rawLeavesOf(rawLayout).some(({ panels }) =>
    panels.some(isLegacyBrowserPlaceholder),
  );
}

function rawBoundBrowserIds(rawLayout: unknown): Set<string> {
  const ids = new Set<string>();
  for (const { panels } of rawLeavesOf(rawLayout)) {
    for (const entry of panels) {
      if (isBrowserEntry(entry)) {
        const id = boundBrowserIdOf(entry);
        if (id !== null) {
          ids.add(id);
        }
      }
    }
  }
  return ids;
}

function appendRecoveryPanelToRawLayout(rawLayout: unknown): unknown {
  if (!isRecord(rawLayout) || !isRecord(rawLayout.grid)) {
    return rawLayout;
  }
  let inserted = false;
  const transformNode = (node: unknown): unknown => {
    if (!isRecord(node)) {
      return node;
    }
    if (node.type === 'branch' && isUnknownArray(node.children)) {
      return { ...node, children: node.children.map(transformNode) };
    }
    if (inserted || node.type !== 'leaf' || !isUnknownArray(node.panels)) {
      return node;
    }
    inserted = true;
    const panels = node.panels;
    return {
      ...node,
      panels: [
        ...panels,
        {
          panelId: browserPanelIdFor(RECOVERY_BROWSER_ID),
          kind: 'browser',
          instance: { browserId: RECOVERY_BROWSER_ID },
        },
      ],
    };
  };
  return {
    ...rawLayout,
    grid: {
      ...rawLayout.grid,
      root: transformNode(rawLayout.grid.root),
    },
  };
}

interface BoundBrowserEntrySeed {
  panelId: string;
  browserId: string;
}

function replacePlaceholderInRawLayout(
  rawLayout: unknown,
  browserIds: readonly string[],
  activeBrowserId: string | null,
): unknown {
  if (!isRecord(rawLayout) || !isRecord(rawLayout.grid)) {
    return rawLayout;
  }
  let replaced = false;

  const transformNode = (node: unknown): unknown => {
    if (!isRecord(node)) {
      return node;
    }
    if (node.type === 'branch' && Array.isArray(node.children)) {
      return { ...node, children: node.children.map(transformNode) };
    }
    if (node.type !== 'leaf' || !isUnknownArray(node.panels)) {
      return node;
    }
    const placeholderIndex = node.panels.findIndex(isLegacyBrowserPlaceholder);
    if (placeholderIndex === -1) {
      return node;
    }

    const placeholder = node.panels[placeholderIndex];
    if (!isRecord(placeholder)) {
      return node;
    }
    const placeholderPanelId =
      typeof placeholder.panelId === 'string' && placeholder.panelId.length > 0
        ? placeholder.panelId
        : browserIds.length > 0
          ? browserPanelIdFor(browserIds[0])
          : 'panel-browser';
    const pinned = placeholder.pinned === true;

    const seeds: BoundBrowserEntrySeed[] = replaced
      ? []
      : browserIds.map((browserId, index) => ({
          panelId:
            index === 0 ? placeholderPanelId : browserPanelIdFor(browserId),
          browserId,
        }));
    replaced = true;

    const boundEntries = seeds.map((seed) => ({
      panelId: seed.panelId,
      kind: 'browser',
      instance: { browserId: seed.browserId },
      ...(pinned ? { pinned: true } : {}),
    }));

    const panels: unknown[] = [];
    for (let index = 0; index < node.panels.length; index += 1) {
      const entry: unknown = node.panels[index];
      if (index === placeholderIndex) {
        panels.push(...boundEntries);
        continue;
      }
      if (isLegacyBrowserPlaceholder(entry)) {
        continue;
      }
      panels.push(entry);
    }

    let activePanelId = node.activePanelId;
    if (activePanelId === placeholder.panelId) {
      if (boundEntries.length === 0) {
        const firstPanel = panels[0];
        activePanelId =
          isRecord(firstPanel) && typeof firstPanel.panelId === 'string'
            ? firstPanel.panelId
            : null;
      } else {
        const activeSeed =
          activeBrowserId !== null
            ? seeds.find((seed) => seed.browserId === activeBrowserId)
            : undefined;
        activePanelId = (activeSeed ?? seeds[0]).panelId;
      }
    }

    return { ...node, panels, activePanelId };
  };

  return {
    ...rawLayout,
    grid: {
      ...rawLayout.grid,
      root: transformNode(rawLayout.grid.root),
    },
  };
}

function buildPersistedState(
  bucket: WorktreeBrowserBucket,
): PersistedWorktreeBrowserStateFile {
  return {
    version: 1,
    browserOrder: [...bucket.browserOrder],
    activeBrowserId: bucket.activeBrowserId,
    browsers: bucket.browserOrder
      .map((browserId) => bucket.browsers[browserId])
      .filter((snapshot): snapshot is BrowserSessionSnapshot =>
        Boolean(snapshot),
      ),
  };
}

async function saveNormalizedBrowserState(worktreeKey: string): Promise<void> {
  const bucket = useBrowserStore.getState().worktrees[worktreeKey];
  if (!bucket?.hydrated) {
    return;
  }
  const { projectId, worktreeId } = splitWorktreeKey(worktreeKey);
  await window.api.browser
    .saveWorktreeState({
      projectId,
      worktreeId,
      state: buildPersistedState(bucket),
    })
    .catch(() => undefined);
}

function liveBoundBrowserIds(worktreeKey: string): Map<
  string,
  {
    layoutKey: string;
    groupId: string;
    panelId: string;
  }
> {
  const layouts = usePanelLayoutStore.getState().layouts;
  const bound = new Map<
    string,
    { layoutKey: string; groupId: string; panelId: string }
  >();
  for (const [layoutKey, layout] of Object.entries(layouts)) {
    if (layoutKey !== worktreeKey && !layoutKey.startsWith(`${worktreeKey}#`)) {
      continue;
    }
    for (const [groupId, group] of Object.entries(layout.groups)) {
      for (const tab of group.tabs) {
        if (tab.kind !== 'browser') {
          continue;
        }
        const browserId = tab.instance?.browserId;
        if (browserId !== undefined && browserId.length > 0) {
          bound.set(browserId, { layoutKey, groupId, panelId: tab.panelId });
        }
      }
    }
  }
  return bound;
}

function reconcileSessionsWithPanels(worktreeKey: string): boolean {
  const { projectId, worktreeId } = splitWorktreeKey(worktreeKey);
  const bucket = useBrowserStore.getState().worktrees[worktreeKey];
  if (!bucket?.hydrated) {
    return false;
  }
  const bound = liveBoundBrowserIds(worktreeKey);
  let changed = false;

  for (const [browserId, location] of Array.from(bound.entries())) {
    if (isRecoveryBrowserId(browserId)) {
      continue;
    }
    if (bucket.browsers[browserId] !== undefined) {
      continue;
    }
    changed = true;
    usePanelLayoutStore
      .getState()
      .closeTab(location.layoutKey, location.groupId, location.panelId);
    useGitHubStore
      .getState()
      .addToast(STALE_BROWSER_PANEL_TOAST, 'warning', undefined, {
        projectId,
        worktreeId,
      });
  }

  return changed;
}

function appendRecoveryPanelToLiveLayout(worktreeKey: string): boolean {
  if (liveBoundBrowserIds(worktreeKey).size > 0) {
    return false;
  }
  const layout = usePanelLayoutStore.getState().layouts[worktreeKey];
  const groupId =
    layout?.activeGroupId ?? Object.keys(layout?.groups ?? {})[0] ?? null;
  if (groupId === null) {
    return false;
  }
  return (
    (usePanelLayoutStore.getState().addTab(worktreeKey, groupId, 'browser', {
      panelId: browserPanelIdFor(RECOVERY_BROWSER_ID),
      instance: { browserId: RECOVERY_BROWSER_ID },
    }) ??
      usePanelLayoutStore.getState().addTab(worktreeKey, groupId, 'browser', {
        instance: { browserId: RECOVERY_BROWSER_ID },
      })) !== null
  );
}

export interface BrowserPanelMigrationPlan {
  readonly layout: unknown;
  readonly recovery: boolean;
  readonly migrated: boolean;
  finalize(outcome: 'restored' | 'default'): Promise<void>;
}

export function readBrowserStateAhead(worktreeKey: string): Promise<void> {
  if (readRemoteControlContext().mode === 'remote') return Promise.resolve();
  const { projectId, worktreeId } = splitWorktreeKey(worktreeKey);
  return ensureBrowserWorktreeHydrated(projectId, worktreeId);
}

export async function prepareBrowserPanelMigration(
  worktreeKey: string,
  rawLayout: unknown,
): Promise<BrowserPanelMigrationPlan> {
  if (readRemoteControlContext().mode === 'remote') {
    const hasPlaceholder = rawLayoutHasLegacyBrowserPlaceholder(rawLayout);
    if (hasPlaceholder) {
      suspendPanelLayoutPersistence(worktreeKey);
    }
    return {
      layout: hasPlaceholder
        ? replacePlaceholderInRawLayout(rawLayout, [], null)
        : rawLayout,
      recovery: false,
      migrated: false,
      finalize: () => Promise.resolve(),
    };
  }

  const { projectId, worktreeId } = splitWorktreeKey(worktreeKey);
  const hasPlaceholder = rawLayoutHasLegacyBrowserPlaceholder(rawLayout);

  await ensureBrowserWorktreeHydrated(projectId, worktreeId).catch(
    () => undefined,
  );
  let bucket = useBrowserStore.getState().worktrees[worktreeKey];
  const hydrated = bucket?.hydrated === true;

  if (!hydrated) {
    pendingRecoveries.add(worktreeKey);
    suspendPanelLayoutPersistence(worktreeKey);
    const alreadyBound = rawBoundBrowserIds(rawLayout);
    const layout = hasPlaceholder
      ? replacePlaceholderInRawLayout(
          rawLayout,
          [RECOVERY_BROWSER_ID],
          RECOVERY_BROWSER_ID,
        )
      : alreadyBound.size > 0
        ? rawLayout
        : appendRecoveryPanelToRawLayout(rawLayout);
    return {
      layout,
      recovery: true,
      migrated: false,
      finalize: (): Promise<void> => {
        appendRecoveryPanelToLiveLayout(worktreeKey);
        return Promise.resolve();
      },
    };
  }

  pendingRecoveries.delete(worktreeKey);

  let migrated = false;
  let layout = rawLayout;
  if (hasPlaceholder) {
    bucket = useBrowserStore.getState().worktrees[worktreeKey];
    let browserOrder = bucket ? [...bucket.browserOrder] : [];
    const alreadyBound = rawBoundBrowserIds(rawLayout);
    browserOrder = browserOrder.filter((id) => !alreadyBound.has(id));
    if (browserOrder.length === 0 && alreadyBound.size === 0) {
      try {
        const snapshot = await useBrowserStore
          .getState()
          .createBrowser(projectId, worktreeId);
        browserOrder = [snapshot.id];
      } catch {
        browserOrder = [];
      }
    }
    if (browserOrder.length > 0) {
      const activeBrowserId =
        useBrowserStore.getState().worktrees[worktreeKey]?.activeBrowserId ??
        null;
      layout = replacePlaceholderInRawLayout(
        rawLayout,
        browserOrder,
        activeBrowserId,
      );
      migrated = true;
    } else {
      layout = replacePlaceholderInRawLayout(rawLayout, [], null);
    }
  }

  return {
    layout,
    recovery: false,
    migrated,
    finalize: async (outcome): Promise<void> => {
      if (outcome === 'default') {
        const appended = appendPreservedBrowserTabs(worktreeKey);
        if (appended) {
          await saveNormalizedBrowserState(worktreeKey);
          schedulePanelLayoutSave(worktreeKey, { userInitiated: false });
        }
        return;
      }
      const appended = appendPreservedBrowserTabs(worktreeKey);
      const reconciled = reconcileSessionsWithPanels(worktreeKey);
      if (migrated || appended || reconciled) {
        await saveNormalizedBrowserState(worktreeKey);
        schedulePanelLayoutSave(worktreeKey, { userInitiated: false });
      }
    },
  };
}

function appendPreservedBrowserTabs(worktreeKey: string): boolean {
  const bucket = useBrowserStore.getState().worktrees[worktreeKey];
  if (!bucket?.hydrated || bucket.browserOrder.length === 0) {
    return false;
  }
  const store = usePanelLayoutStore.getState();
  const layout = store.layouts[worktreeKey];
  if (!layout) {
    return false;
  }
  const groupId = layout.activeGroupId ?? Object.keys(layout.groups)[0] ?? null;
  if (groupId === null) {
    return false;
  }
  let added = false;
  for (const browserId of bucket.browserOrder) {
    const instanceKey = getPanelInstanceKey({
      kind: 'browser',
      instance: { browserId },
    });
    if (findPanelByInstanceKey(worktreeKey, instanceKey) !== null) {
      continue;
    }
    const panelId =
      usePanelLayoutStore.getState().addTab(worktreeKey, groupId, 'browser', {
        panelId: browserPanelIdFor(browserId),
        instance: { browserId },
      }) ??
      usePanelLayoutStore.getState().addTab(worktreeKey, groupId, 'browser', {
        instance: { browserId },
      });
    if (panelId !== null) {
      added = true;
    }
  }
  return added;
}

export async function completeBrowserMigrationRecovery(
  projectId: string,
  worktreeId: string,
): Promise<void> {
  const worktreeKey = worktreeKeyOf(projectId, worktreeId);
  if (!pendingRecoveries.has(worktreeKey)) {
    return;
  }
  const bucket = useBrowserStore.getState().worktrees[worktreeKey];
  if (!bucket?.hydrated) {
    return;
  }

  const recoveryLocation = findPanelByInstanceKey(
    worktreeKey,
    getPanelInstanceKey({
      kind: 'browser',
      instance: { browserId: RECOVERY_BROWSER_ID },
    }),
  );
  if (recoveryLocation === null) {
    if (liveBoundBrowserIds(worktreeKey).size > 0) {
      appendPreservedBrowserTabs(worktreeKey);
      reconcileSessionsWithPanels(worktreeKey);
      await saveNormalizedBrowserState(worktreeKey);
      pendingRecoveries.delete(worktreeKey);
      resumePanelLayoutPersistence(worktreeKey);
      schedulePanelLayoutSave(worktreeKey, { userInitiated: false });
    }
    return;
  }

  const store = usePanelLayoutStore.getState();
  const layout = store.layouts[recoveryLocation.layoutKey];
  const group = layout?.groups[recoveryLocation.groupId];
  const recoveryTab = group?.tabs.find(
    (tab) => tab.panelId === recoveryLocation.panelId,
  );
  if (!layout || !group || !recoveryTab) {
    return;
  }
  const wasActive = group.activePanelId === recoveryLocation.panelId;
  const pinned = recoveryTab.pinned === true;

  const alreadyBoundSessionIds = new Set(
    Array.from(liveBoundBrowserIds(worktreeKey).keys()).filter(
      (browserId) =>
        !isRecoveryBrowserId(browserId) &&
        bucket.browsers[browserId] !== undefined,
    ),
  );
  let browserOrder = bucket.browserOrder.filter(
    (browserId) => !alreadyBoundSessionIds.has(browserId),
  );
  if (browserOrder.length === 0 && alreadyBoundSessionIds.size > 0) {
    usePanelLayoutStore
      .getState()
      .closeTab(
        recoveryLocation.layoutKey,
        recoveryLocation.groupId,
        recoveryLocation.panelId,
      );
    reconcileSessionsWithPanels(worktreeKey);
    await saveNormalizedBrowserState(worktreeKey);
    pendingRecoveries.delete(worktreeKey);
    resumePanelLayoutPersistence(worktreeKey);
    schedulePanelLayoutSave(worktreeKey, { userInitiated: false });
    return;
  }
  if (browserOrder.length === 0) {
    try {
      const snapshot = await useBrowserStore
        .getState()
        .createBrowser(projectId, worktreeId);
      browserOrder = [snapshot.id];
    } catch {
      return;
    }
  }

  const [firstBrowserId, ...restBrowserIds] = browserOrder;
  const replaced = usePanelLayoutStore
    .getState()
    .replaceTab(
      recoveryLocation.layoutKey,
      recoveryLocation.groupId,
      recoveryLocation.panelId,
      {
        panelId: recoveryLocation.panelId,
        kind: 'browser',
        instance: { browserId: firstBrowserId },
        ...(pinned ? { pinned: true } : {}),
      },
    );
  if (!replaced) {
    return;
  }
  let previousPanelId = recoveryLocation.panelId;
  for (const browserId of restBrowserIds) {
    const panelId = usePanelLayoutStore
      .getState()
      .addTab(recoveryLocation.layoutKey, recoveryLocation.groupId, 'browser', {
        panelId: browserPanelIdFor(browserId),
        instance: { browserId },
      });
    if (panelId === null) {
      continue;
    }
    if (pinned) {
      usePanelLayoutStore
        .getState()
        .setTabPinned(
          recoveryLocation.layoutKey,
          recoveryLocation.groupId,
          panelId,
          true,
        );
    }
    const currentGroup =
      usePanelLayoutStore.getState().layouts[recoveryLocation.layoutKey]
        ?.groups[recoveryLocation.groupId];
    const anchorIndex =
      currentGroup?.tabs.findIndex((tab) => tab.panelId === previousPanelId) ??
      -1;
    if (anchorIndex !== -1) {
      usePanelLayoutStore
        .getState()
        .reorderTab(
          recoveryLocation.layoutKey,
          recoveryLocation.groupId,
          panelId,
          anchorIndex + 1,
        );
    }
    previousPanelId = panelId;
  }

  if (wasActive) {
    const activeBrowserId =
      useBrowserStore.getState().worktrees[worktreeKey]?.activeBrowserId;
    const activePanel =
      activeBrowserId !== null && activeBrowserId !== undefined
        ? findPanelByInstanceKey(
            worktreeKey,
            getPanelInstanceKey({
              kind: 'browser',
              instance: { browserId: activeBrowserId },
            }),
          )
        : null;
    if (activePanel !== null) {
      usePanelLayoutStore
        .getState()
        .selectTab(
          activePanel.layoutKey,
          activePanel.groupId,
          activePanel.panelId,
          {
            focus: false,
          },
        );
    }
  }

  reconcileSessionsWithPanels(worktreeKey);
  await saveNormalizedBrowserState(worktreeKey);
  pendingRecoveries.delete(worktreeKey);
  resumePanelLayoutPersistence(worktreeKey);
  schedulePanelLayoutSave(worktreeKey, { userInitiated: false });
}

setBrowserHydrationRecoveryHandler(completeBrowserMigrationRecovery);
