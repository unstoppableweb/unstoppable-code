import {
  getSidebarNavItemDefs as getSharedSidebarNavItemDefs,
  type SidebarNavItemDef,
} from '@canopy/ui-app';

export type { SidebarNavItemDef };

export function getSidebarNavItemDefs(): Record<string, SidebarNavItemDef> {
  return getSharedSidebarNavItemDefs();
}
