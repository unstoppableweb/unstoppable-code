import type { PanelKind } from '@canopy/protocol';
import {
  findPanelByInstanceKey,
  getAuxPanelLayoutOwnerKey,
  getPanelInstanceKey,
  usePanelLayoutStore,
  type PanelInstanceLocation,
  type WorktreePanelLayout,
} from '@/stores/panelLayoutStore';
import { getActivitySectionDefinition } from '@/components/activity/activity-sections';
import { getWorkspaceLayoutMode } from '@/stores/workspaceLayoutModeStore';
import { ensureMinimalDestination } from './minimal-layout';
import {
  DEFAULT_ACTIVITY_PANEL_ID,
  DEFAULT_EXTRAS_GROUP_ID,
} from './panel-group-ids';
import { revealPanel } from './panel-reveal';
import {
  COST_PANEL_ID,
  COST_PANEL_TITLE,
  costPanelSeed,
} from '@/lib/cost/open-cost-panels';

/**
 * Narrows a group to its minimum width, keeping its height.
 */
function fitGroupToMinimumWidth(worktreeKey: string, groupId: string): void {
  const store = usePanelLayoutStore.getState();
  const layout = store.layouts[worktreeKey];
  const view = layout?.leafViews.get(groupId);
  if (!layout || !view) return;
  const { height } = layout.grid.getViewSize(view);
  store.resizeGroup(worktreeKey, groupId, {
    width: view.minimumWidth,
    height,
  });
}

/**
 * Opens one Activity section as its own tab in the Side Panel, or reveals the
 * tab when the section is already open somewhere in the worktree. The Activity
 * card's rows use it, so the card stays a short list and each section gets
 * the room of a panel. `false` when the section has no panel of its own, the
 * layout is Advanced (no Side Panel), or the Side Panel cannot take a tab;
 * the caller then shows the section in place.
 */
export function openActivitySectionInSidePanel(
  worktreeKey: string,
  sectionId: string,
): boolean {
  if (sectionId === 'cost') {
    return openCostSectionInSidePanel(worktreeKey);
  }
  const definition = getActivitySectionDefinition(sectionId);
  if (definition === undefined) return false;
  const instance = { sectionId };
  const existing = findPanelByInstanceKey(
    worktreeKey,
    getPanelInstanceKey({ kind: 'activity-card', instance }),
  );
  if (existing !== null) {
    revealPanel(existing);
    return true;
  }
  return addToSidePanel(worktreeKey, 'activity-card', (store, groupId) =>
    store.addTab(worktreeKey, groupId, 'activity-card', {
      instance,
      title: definition.title,
    }),
  );
}

/**
 * Adds a tab to Minimal's Side Panel and reveals it. `false` in Advanced
 * (the user's own arrangement, with no Side Panel) or when the Side Panel
 * cannot take the tab.
 *
 * A Side Panel that held nothing before (no tab but its New tab placeholder)
 * opens at its minimum width, with the new tab in place of the New tab: it is
 * a side view of the chat, so the chat keeps the room. One that already holds
 * real tabs keeps them, and the width the user gave it.
 */
function addToSidePanel(
  worktreeKey: string,
  kind: PanelKind,
  add: (
    store: ReturnType<typeof usePanelLayoutStore.getState>,
    groupId: string,
  ) => string | null,
): boolean {
  if (getWorkspaceLayoutMode(worktreeKey) !== 'minimal') return false;
  const groupId =
    ensureMinimalDestination(worktreeKey, kind) ?? DEFAULT_EXTRAS_GROUP_ID;
  const tabsBefore =
    usePanelLayoutStore.getState().layouts[worktreeKey]?.groups[groupId]
      ?.tabs ?? [];
  const wasEmpty = tabsBefore.every((tab) => tab.kind === 'new-tab');
  const store = usePanelLayoutStore.getState();
  const panelId = add(store, groupId);
  if (panelId === null) return false;
  revealPanel({ layoutKey: worktreeKey, groupId, panelId });
  if (wasEmpty) {
    // The new tab replaces the placeholder rather than sitting beside it.
    for (const tab of tabsBefore) {
      store.closeTab(worktreeKey, groupId, tab.panelId);
    }
    fitGroupToMinimumWidth(worktreeKey, groupId);
  }
  return true;
}

function findActivityTab(worktreeKey: string): PanelInstanceLocation | null {
  return findPanelByInstanceKey(
    worktreeKey,
    getPanelInstanceKey({ kind: 'activity-section' }),
  );
}

/**
 * Shows the whole Activity panel as a Side Panel tab: reveals it wherever it
 * already is in the worktree, else adds it to Minimal's Side Panel. `false`
 * when neither works (Advanced with no Activity panel open).
 */
export function openActivityInSidePanel(worktreeKey: string): boolean {
  const existing = findActivityTab(worktreeKey);
  if (existing !== null) {
    revealPanel(existing);
    return true;
  }
  return addToSidePanel(
    worktreeKey,
    'activity-section',
    (store, groupId) =>
      store.addTab(worktreeKey, groupId, 'activity-section', {
        panelId: DEFAULT_ACTIVITY_PANEL_ID,
      }) ?? store.addTab(worktreeKey, groupId, 'activity-section'),
  );
}

/**
 * Closes the worktree's Activity panel tab: wherever it is, or with
 * `mainWindowOnly`, only when it sits in the main window, not a pop-out.
 */
export function closeActivityTab(
  worktreeKey: string,
  { mainWindowOnly = false }: { readonly mainWindowOnly?: boolean } = {},
): void {
  const existing = findActivityTab(worktreeKey);
  if (existing === null) return;
  if (mainWindowOnly && existing.layoutKey !== worktreeKey) return;
  usePanelLayoutStore
    .getState()
    .closeTab(existing.layoutKey, existing.groupId, existing.panelId);
}

type SidePanelLayout = Pick<WorktreePanelLayout, 'groups' | 'maximizedGroupId'>;

/**
 * Whether `worktreeKey`'s Activity panel sits in a pop-out window, where it
 * shows on its own whichever tab the Side Panel shows.
 */
export function isActivityInPopOut(
  layouts: Readonly<Record<string, SidePanelLayout | undefined>>,
  worktreeKey: string,
): boolean {
  return Object.entries(layouts).some(
    ([layoutKey, layout]) =>
      getAuxPanelLayoutOwnerKey(layoutKey) === worktreeKey &&
      layout !== undefined &&
      Object.values(layout.groups).some((group) =>
        group.tabs.some((tab) => tab.kind === 'activity-section'),
      ),
  );
}

/**
 * Whether the main window shows the Activity panel: the shown tab of a group
 * that is open and not behind another group's maximize. Usually the Side
 * Panel, but the person may have moved the tab to another group.
 */
export function isActivityTabShown(
  layout: SidePanelLayout | undefined,
): boolean {
  if (layout === undefined) return false;
  return Object.entries(layout.groups).some(
    ([groupId, group]) =>
      group.collapsed === undefined &&
      (layout.maximizedGroupId === null ||
        layout.maximizedGroupId === groupId) &&
      group.tabs.some(
        (tab) =>
          tab.panelId === group.activePanelId &&
          tab.kind === 'activity-section',
      ),
  );
}

/** Cost is a singleton content panel, not an `activity-card` section tab. */
function openCostSectionInSidePanel(worktreeKey: string): boolean {
  // Advanced has no Side Panel. In that layout the card row expands in place,
  // even if an unrelated Cost panel happens to exist in another group.
  if (getWorkspaceLayoutMode(worktreeKey) !== 'minimal') return false;

  const seed = costPanelSeed();
  const instance = seed.instance ?? {};
  const existing = findPanelByInstanceKey(
    worktreeKey,
    getPanelInstanceKey({ kind: seed.kind, instance }),
  );
  if (existing !== null) {
    revealPanel(existing);
    return true;
  }
  const options = {
    title: COST_PANEL_TITLE,
    ...(Object.keys(instance).length > 0 ? { instance } : {}),
  };
  return addToSidePanel(
    worktreeKey,
    seed.kind,
    (store, groupId) =>
      store.addTab(worktreeKey, groupId, seed.kind, {
        ...options,
        panelId: COST_PANEL_ID,
      }) ?? store.addTab(worktreeKey, groupId, seed.kind, options),
  );
}
