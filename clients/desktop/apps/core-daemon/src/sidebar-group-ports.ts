import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createDaemonPreferences } from '@canopy/core-runtime/node/preferences/daemon-document';
import { DESKTOP_PREFERENCES_CODEC } from '@canopy/core-runtime/node/preferences/domain';
import { DOMAIN_PREFERENCES_RECORD_CODEC } from '@canopy/core-runtime/node/preferences/domain/record-codec';
import { STORAGE_OWNERSHIP } from '@canopy/core-runtime/storage';
import type { W5HostedWorktreeSettingsModuleOptions } from '@canopy/core-runtime/node/w5/workspace-metadata/worktree-settings-module';
import { readPreferencesEnvelopeRecord } from '@canopy/protocol/preferences';
import { USAGE_DATA_KEYS } from '@canopy/protocol/usage-data';
import { orderedSidebarItemGroups } from '@canopy/desktop-shared/lib/sidebar-item-group-actions';
import { sidebarGroupStackUnits } from '@canopy/desktop-shared/lib/worktree-grouping';

// CAN-9912 named exception (Ruling 17:52 UK Dec 14): main's pure stack units
// and group nav order. Removal trigger: they move to @canopy/protocol/sidebar.
type WorktreeRows = Parameters<typeof sidebarGroupStackUnits>[0];
type Host = NonNullable<
  W5HostedWorktreeSettingsModuleOptions['sidebarGroupHost']
>;

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

async function readGroupingEnvelopeReadOnly(
  filePath: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | null> {
  signal?.throwIfAborted();
  let raw: string;
  try {
    raw = await readFile(filePath, {
      encoding: 'utf8',
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw error;
    return null;
  }
  signal?.throwIfAborted();
  try {
    return readPreferencesEnvelopeRecord(JSON.parse(raw));
  } catch {
    return null;
  }
}

/**
 * `core.worktree.update`'s sidebar group host (revision 3). The write
 * preference reader uses a never-written repository view (`undefined` when the
 * read proves nothing). The list preference reader projects `preferences.json`
 * -> `preferences.last-good.json` -> defaults directly without touching or
 * latching the write repository (CAN-9905).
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
  const primaryPath = join(dataRoot, 'preferences.json');
  const lastGoodPath = join(dataRoot, 'preferences.last-good.json');
  return {
    async readGroupChildBranchesWithBase() {
      const served = await preferences.repository.readServed('persisted');
      if (served.outcome === 'pending') return undefined;
      return DESKTOP_PREFERENCES_CODEC.normalize(served.preferences, 'runtime')
        .groupChildBranchesWithBase;
    },
    async readGroupChildBranchesWithBaseForList(signal?: AbortSignal) {
      signal?.throwIfAborted();
      const primary = await readGroupingEnvelopeReadOnly(primaryPath, signal);
      if (primary !== null) {
        return DESKTOP_PREFERENCES_CODEC.normalize(primary, 'runtime')
          .groupChildBranchesWithBase;
      }
      const lastGood = await readGroupingEnvelopeReadOnly(lastGoodPath, signal);
      if (lastGood !== null) {
        return DESKTOP_PREFERENCES_CODEC.normalize(lastGood, 'runtime')
          .groupChildBranchesWithBase;
      }
      return DESKTOP_PREFERENCES_CODEC.defaults.groupChildBranchesWithBase;
    },
    stackUnits: (rows, grouped) =>
      sidebarGroupStackUnits(rows as WorktreeRows, grouped),
    orderGroups: ({ groups, order, pinnedIds }) => {
      const nav = orderedSidebarItemGroups(groups, order, pinnedIds).map(
        ({ id }) => id,
      );
      return [...groups].sort((a, b) => nav.indexOf(a.id) - nav.indexOf(b.id));
    },
  };
}
