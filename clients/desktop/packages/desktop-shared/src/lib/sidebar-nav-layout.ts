export {
  DEFAULT_SIDEBAR_NAV_LAYOUT,
  LEGACY_DEFAULT_SIDEBAR_NAV_LAYOUT,
  SIDEBAR_NAV_ITEM_KEYS,
  createDefaultSidebarNavLayout,
  isLegacyDefaultSidebarNavLayout,
  reconcileSidebarNavLayout,
} from '@canopy/protocol/sidebar';

import {
  splitSidebarNavLayout,
  type SidebarNavLayout,
} from '@canopy/protocol/sidebar';

export interface SidebarNavVisibilityOptions {
  workersVisible?: boolean;
  ledgerEnabled?: boolean;
  sharedArtifactsVisible?: boolean;
  decisionsVisible?: boolean;
  experimentHiddenKeys?: readonly string[];
}

export function isSidebarNavKeyVisible(
  key: string,
  opts: SidebarNavVisibilityOptions,
): boolean {
  return (
    key !== 'remote-control' &&
    (key !== 'workers' || opts.workersVisible === true) &&
    (key !== 'feed' || opts.ledgerEnabled === true) &&
    (key !== 'shared-artifacts' || opts.sharedArtifactsVisible === true) &&
    (key !== 'decisions' || opts.decisionsVisible === true) &&
    opts.experimentHiddenKeys?.includes(key) !== true
  );
}

export function deriveSidebarNavRegions(
  layout: SidebarNavLayout,
  opts: SidebarNavVisibilityOptions,
): { mainNav: string[]; more: string[] } {
  const visible = (key: string): boolean => isSidebarNavKeyVisible(key, opts);
  const regions = splitSidebarNavLayout(layout);
  return {
    mainNav: regions.mainNav.filter(visible),
    more: regions.more.filter(visible),
  };
}
