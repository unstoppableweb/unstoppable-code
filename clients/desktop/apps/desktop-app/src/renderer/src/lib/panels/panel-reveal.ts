import {
  getAuxPanelLayoutOwnerKey,
  usePanelLayoutStore,
  type PanelInstanceLocation,
} from '@/stores/panelLayoutStore';
import {
  usePanelWindowsStore,
  type PanelAuxWindowRecord,
} from '@/stores/panelWindowsStore';

export interface RevealPanelOptions {
  readonly focus?: boolean;
  readonly focusWindow?: boolean;
}

export function revealPanel(
  location: PanelInstanceLocation,
  options: RevealPanelOptions = {},
): void {
  if (options.focus === false) return;
  const store = usePanelLayoutStore.getState();
  const maximizedGroupId =
    store.layouts[location.layoutKey]?.maximizedGroupId ?? null;
  if (maximizedGroupId !== null && maximizedGroupId !== location.groupId) {
    store.maximizeGroup(location.layoutKey, maximizedGroupId, false);
  }
  store.ensureGroupExpanded(location.layoutKey, location.groupId);
  store.selectTab(location.layoutKey, location.groupId, location.panelId);
  store.focusGroup(location.layoutKey, location.groupId);
  if (options.focusWindow !== false) {
    focusAuxWindowForLayout(location.layoutKey);
  }
}

export function findAuxWindowForLayout(
  layoutKey: string,
): PanelAuxWindowRecord | null {
  const records = Object.values(usePanelWindowsStore.getState().auxWindows);
  return records.find((record) => record.layoutKey === layoutKey) ?? null;
}

export function focusAuxWindowForLayout(layoutKey: string): boolean {
  return usePanelWindowsStore.getState().focusAuxWindowForLayout(layoutKey);
}

export function findPanelLocation(
  worktreeKey: string,
  panelId: string,
): PanelInstanceLocation | null {
  const layouts = usePanelLayoutStore.getState().layouts;
  const familyKeys = [
    worktreeKey,
    ...Object.keys(layouts).filter(
      (layoutKey) => getAuxPanelLayoutOwnerKey(layoutKey) === worktreeKey,
    ),
  ];
  for (const layoutKey of familyKeys) {
    const groups = layouts[layoutKey]?.groups ?? {};
    for (const [groupId, group] of Object.entries(groups)) {
      if (group.tabs.some((tab) => tab.panelId === panelId)) {
        return { layoutKey, groupId, panelId };
      }
    }
  }
  return null;
}
