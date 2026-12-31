import { join } from 'node:path';
import {
  PLUGIN_HARNESS_INSTALLS_FILE,
  createItemHarnessInstallReader,
} from '@canopy/core-runtime/node/catalog/plugin-harness-install';
import {
  harnessInstallItemKey,
  type HarnessInstallItemRef,
  type ItemHarnessInstalls,
} from '@canopy/protocol/plugins';
import { getDataDir } from '../lib/paths';

export {
  itemInstalledFor,
  servedItemHarnessInstalls,
  withPluginHarnessInstalls,
  type StagedPlugin,
} from '@canopy/core-runtime/node/catalog/plugin-harness-install';

export const pendingHarnessReleases = new Map<
  string,
  Extract<HarnessInstallItemRef, { kind: 'plugin' }>
>();

export function withPendingHarnessWrites(
  records: Record<string, ItemHarnessInstalls>,
): Record<string, ItemHarnessInstalls> {
  if (pendingHarnessReleases.size > 0)
    for (const [key, record] of Object.entries(records)) {
      const companions = record.companions?.filter(
        (entry) =>
          !pendingHarnessReleases.has(harnessInstallItemKey(entry.item)),
      );
      if (companions === undefined || companions === record.companions)
        continue;
      if (companions.length === record.companions?.length) continue;
      if (companions.length === 0 && Object.keys(record.harnesses).length === 0)
        delete records[key];
      else
        records[key] = {
          ...record,
          companions: companions.length > 0 ? companions : undefined,
        };
    }
  return records;
}

export function createPendingAwareHarnessInstallReader(): {
  read(): Promise<Record<string, ItemHarnessInstalls>>;
} {
  const reader = createItemHarnessInstallReader(() =>
    join(getDataDir(), PLUGIN_HARNESS_INSTALLS_FILE),
  );
  return {
    read: async () => withPendingHarnessWrites(await reader.read()),
  };
}
