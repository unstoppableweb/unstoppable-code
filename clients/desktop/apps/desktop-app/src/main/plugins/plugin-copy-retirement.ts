import type { PluginCacheIndex } from '@canopy/execution-engine/node/plugins/catalog-read-health';
import { pluginCopyPathIdentity as pathIdentity } from '@canopy/execution-engine/node/plugins/plugin-copy-references';
import { sweepPluginCache } from '@canopy/execution-engine/node/plugins/plugin-copy-sweep';
import { getDataDir, getPluginCacheDir } from '../lib/paths';
import { publishPluginCachePair } from './plugin-catalog-store';
import {
  admitsPluginCopySweep,
  taintPluginCopyEvidence,
  reconfirmsPluginCopyEvidence,
  reconfirmsPluginCopyProviderAbsence,
} from './plugin-copy-provider-evidence';

export function retirePluginCopies(
  index: PluginCacheIndex,
  paths: Iterable<string>,
): void {
  const retired = new Map<
    string,
    NonNullable<PluginCacheIndex['retired']>[number]
  >();
  for (const entry of index.retired ?? []) {
    const key = pathIdentity(entry.cachePath) ?? entry.cachePath;
    const previous = retired.get(key);
    // Unrelated retirements must not shorten a duplicate's grace or resolve an unknown age.
    if (
      !previous ||
      !Number.isFinite(Date.parse(entry.retiredAt)) ||
      Date.parse(entry.retiredAt) > Date.parse(previous.retiredAt)
    )
      retired.set(key, entry);
  }
  const retiredAt = new Date().toISOString();
  for (const cachePath of paths) {
    // A prior retirement may have survived rebinding. Defer from this removal,
    // not the first one, while this process can still hold the path in a session.
    retired.set(pathIdentity(cachePath) ?? cachePath, { cachePath, retiredAt });
  }
  index.retired = Array.from(retired.values());
}

/** Called only in the existing serialized refresh, never on startup or on a read. */
export async function sweepRetiredPluginCopies(
  removeCopy: (candidate: string) => Promise<void>,
  claude: { installedPlugins: string; knownMarketplaces: string },
): Promise<void> {
  if (!admitsPluginCopySweep()) return;
  await sweepPluginCache({
    dataRoot: getDataDir(),
    managedRoot: getPluginCacheDir(),
    claude,
    removeCopy,
    publish: async (index) => {
      await publishPluginCachePair(index);
    },
    provider: {
      admits: admitsPluginCopySweep,
      taint: taintPluginCopyEvidence,
      reconfirm: reconfirmsPluginCopyEvidence,
      reconfirmAbsence: reconfirmsPluginCopyProviderAbsence,
    },
  });
}
