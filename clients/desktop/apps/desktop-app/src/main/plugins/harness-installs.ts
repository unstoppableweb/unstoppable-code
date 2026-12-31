import { join } from 'node:path';
import {
  PLUGIN_HARNESS_INSTALLS_FILE,
  createItemHarnessInstallReader,
  type ItemHarnessInstallReader,
} from '@canopy/core-runtime/node/catalog/plugin-harness-install';
import {
  harnessInstallItemKey,
  type HarnessInstallItemRef,
  type ItemHarnessInstalls,
} from '@canopy/protocol/plugins';
import { getDataDir } from '../lib/paths';

// ---------------------------------------------------------------------------
// One Add for every harness, for plugins and skills (CAN-6816, behind the
// `customize-discovery` Labs experiment). Since CAN-9911 the core daemon
// checks each harness and is the one writer of `plugin-harness-installs.json`
// (`@canopy/core-runtime/node/catalog/plugin-harness-install`). Electron main
// only reads the records: for the rows it serves and for the Claude session
// resolver. Every change goes to the daemon (`./harness-install-runtime.ts`).
// ---------------------------------------------------------------------------

export {
  harnessCopy,
  itemInstalledFor,
  servedItemHarnessInstalls,
  withPluginHarnessInstalls,
  type HarnessCopy,
  type HarnessCopyFacts,
  type ItemHarnessInstallReader,
  type StagedItem,
  type StagedPlugin,
  type StagedSkill,
} from '@canopy/core-runtime/node/catalog/plugin-harness-install';

/** Main's reader of the record file the daemon writes; it never writes it. */
export function createItemHarnessInstallStore(
  filePath: () => string = () =>
    join(getDataDir(), PLUGIN_HARNESS_INSTALLS_FILE),
): ItemHarnessInstallReader {
  return createItemHarnessInstallReader(filePath);
}

// ---------------------------------------------------------------------------
// Link releases the daemon has not confirmed yet (it was unreachable). Until
// a later write lands each one, every read in this process sees its effect,
// and the next record write sends it first (`./harness-install-runtime.ts`),
// so a dropped connection never leaves a user's own plugin linked as another
// item's copy here. An uninstall's record write is not kept here: it fails
// the uninstall's prune, whose recovery receipt retries it.
// ---------------------------------------------------------------------------

/** Plugins added on their own whose links are not released yet, by key. */
export const pendingHarnessReleases = new Map<
  string,
  Extract<HarnessInstallItemRef, { kind: 'plugin' }>
>();

/** `records` with every unconfirmed link release applied. */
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

/** Main's reader with the writes the daemon has not confirmed applied. */
export function createPendingAwareHarnessInstallReader(
  reader: ItemHarnessInstallReader = createItemHarnessInstallStore(),
): { read(): Promise<Record<string, ItemHarnessInstalls>> } {
  return {
    read: async () => withPendingHarnessWrites(await reader.read()),
  };
}
