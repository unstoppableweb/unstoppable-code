import { createDaemonPreferences } from '@canopy/core-runtime/node/preferences/daemon-document';
import { DESKTOP_PREFERENCES_CODEC } from '@canopy/core-runtime/node/preferences/domain';
import { DOMAIN_PREFERENCES_RECORD_CODEC } from '@canopy/core-runtime/node/preferences/domain/record-codec';
import { STORAGE_OWNERSHIP } from '@canopy/core-runtime/storage';
import type { W5HostedWorktreeSettingsModuleOptions } from '@canopy/core-runtime/node/w5/workspace-metadata/worktree-settings-module';
import { USAGE_DATA_KEYS } from '@canopy/protocol/usage-data';
import { orderedSidebarItemGroups } from '@canopy/desktop-shared/lib/sidebar-item-group-actions';
import { sidebarGroupStackUnits } from '@canopy/desktop-shared/lib/worktree-grouping';

// CAN-9912 named exception (Ruling 17:52 UK Dec 14): main's pure stack units
// and group nav order. Removal trigger: they move to @canopy/protocol/sidebar.
type WorktreeRows = Parameters<typeof sidebarGroupStackUnits>[0];
type Host = NonNullable<
  W5HostedWorktreeSettingsModuleOptions['sidebarGroupHost']
>;

/**
 * `core.worktree.update`'s sidebar group host (revision 3). The preference
 * is read from a never-written view; `undefined` (refused) when the read
 * proves nothing.
 */
export function daemonSidebarGroups(dataRoot: string): Host {
  const preferences = createDaemonPreferences({
    dataRoot,
    codec: DOMAIN_PREFERENCES_RECORD_CODEC,
    usageDataKeys: USAGE_DATA_KEYS,
    syncDirectory: () => Promise.resolve('unsupported'),
    ownership: STORAGE_OWNERSHIP,
    readMayRecover: () => false,
    log: { error: (message) => process.stderr.write(`${message}\n`) },
  });
  return {
    async readGroupChildBranchesWithBase() {
      const served = await preferences.repository.readServed('persisted');
      if (served.outcome === 'pending') return undefined;
      return DESKTOP_PREFERENCES_CODEC.normalize(served.preferences, 'runtime')
        .groupChildBranchesWithBase;
    },
    stackUnits: (rows, grouped) =>
      sidebarGroupStackUnits(rows as WorktreeRows, grouped),
    orderGroups: ({ groups, order }) => {
      const nav = orderedSidebarItemGroups(groups, order).map(({ id }) => id);
      return [...groups].sort((a, b) => nav.indexOf(a.id) - nav.indexOf(b.id));
    },
  };
}
