import {
  buildSettingsNavGroups as buildSharedSettingsNavGroups,
  selectSettingsNavRow as selectSharedSettingsNavRow,
  settingsNavLogicalRowKey,
  type SettingsNavGroup as SharedSettingsNavGroup,
  type SettingsNavGroupId as SharedSettingsNavGroupId,
} from '@canopy/ui-app/settings/navigation';
import type { SettingsNavModel } from '@canopy/protocol/settings';
import {
  ADMIN_NAV_ITEMS,
  matchAdminNavKey,
} from '@/components/admin/admin-nav-items';
import { pathSegments } from './settings-path';

export {
  type SettingsNavIcon,
  type SettingsNavRow,
} from '@canopy/ui-app/settings/navigation';

/** The web rail adds the global Admin group, which desktop never shows. */
export type SettingsNavGroupId = SharedSettingsNavGroupId | 'admin';

export type SettingsNavGroup = SharedSettingsNavGroup<SettingsNavGroupId>;

/**
 * The web settings rail: the shared groups for the current scope (account
 * or organization), then Admin for ADMIN viewers.
 */
export function buildSettingsNavGroups(
  model: SettingsNavModel,
): readonly SettingsNavGroup[] {
  const groups: SettingsNavGroup[] = [...buildSharedSettingsNavGroups(model)];
  if (model.adminVisible) {
    groups.push({
      id: 'admin',
      label: 'Admin',
      ariaLabel: 'Admin',
      rows: ADMIN_NAV_ITEMS.map((item) => ({
        key: `admin-${item.key}`,
        label: item.label,
        icon: item.icon,
        href: item.href,
        disabled: false,
        attention: false,
      })),
    });
  }
  return groups;
}

function webLogicalRowKey(
  pathname: string | null | undefined,
  organizationId: string | null,
): string | null {
  const [root] = pathSegments(pathname);
  if (root === 'admin') {
    const key = matchAdminNavKey(pathname);
    return key === null ? null : `admin-${key}`;
  }
  return settingsNavLogicalRowKey(pathname, organizationId);
}

/** {@link selectSharedSettingsNavRow} including the Admin rows. */
export function selectSettingsNavRow(
  groups: readonly SettingsNavGroup[],
  pathname: string | null | undefined,
  organizationId: string | null,
): string | null {
  return selectSharedSettingsNavRow(
    groups,
    pathname,
    organizationId,
    webLogicalRowKey,
  );
}
