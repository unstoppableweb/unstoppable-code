import {
  usePanelLayoutStore,
  type PanelInstanceLocation,
} from '@canopy/ui-app/panel-layout-store';

/**
 * Reveals a tab in its existing group, including leaving another maximized
 * group and expanding its collapsed group.
 */
export function revealRemoteControlPanelLocation(
  location: PanelInstanceLocation,
): PanelInstanceLocation {
  const store = usePanelLayoutStore.getState();
  const maximizedGroupId =
    store.layouts[location.layoutKey]?.maximizedGroupId ?? null;
  if (maximizedGroupId !== null && maximizedGroupId !== location.groupId) {
    store.maximizeGroup(location.layoutKey, maximizedGroupId, false);
  }
  store.ensureGroupExpanded(location.layoutKey, location.groupId);
  store.selectTab(location.layoutKey, location.groupId, location.panelId);
  return location;
}
