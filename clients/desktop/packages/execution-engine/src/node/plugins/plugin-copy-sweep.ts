import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  sweepRetiredPluginCopies,
  eligibleRetirement,
} from '@canopy/core-runtime/node/catalog/plugin-copy-retirement';
import {
  type PluginCacheIndex,
  readPluginCatalogAsync,
  readPluginCatalogUnobservedAsync,
  readPluginCacheIndexAsync,
} from './catalog-read-health';
import {
  createPluginCopyEvidenceReader,
  currentEvidenceStamp,
  isPluginCopyEvidenceRecord,
  type PluginCopyEvidenceStamps,
  stampPluginCopyEvidencePath,
} from './plugin-copy-provider-evidence';
import {
  pluginCopyPathIdentity as pathIdentity,
  pluginCopyProtectionIdentity as protectionIdentity,
  pluginCopyReferenceCollector as referenceCollector,
  observePluginCopyReferences,
  isObservedPluginCopy,
  isPluginCopyReadElsewhere,
} from './plugin-copy-references';
import { BRAND } from '@canopy/brand/current';

const processStartedAt = Date.now();

export async function sweepPluginCache(options: {
  dataRoot: string;
  managedRoot: string;
  claude: { installedPlugins: string; knownMarketplaces: string };
  removeCopy: (candidate: string) => Promise<void>;
  publish(index: PluginCacheIndex): Promise<void>;
  provider:
    | {
        admits(): boolean;
        taint(): void;
        reconfirmAbsence(): Promise<boolean>;
        reconfirm(
          stamps: ReadonlyMap<string, string>,
          unchanged: () => Promise<boolean>,
        ): Promise<boolean>;
      }
    | { listCodexPlugins(): Promise<unknown> };
}): Promise<void> {
  const { dataRoot, managedRoot, claude, removeCopy, provider } = options;
  let valid = true;
  const admitted = (): boolean =>
    valid && (!('admits' in provider) || provider.admits());
  if (!admitted()) return;
  async function damagedPreimageNames(): Promise<string[]> {
    return (await fs.promises.readdir(dataRoot))
      .filter((name) =>
        /^(plugins-cache\.json|plugin-cache-index\.json)\.damaged-/.test(name),
      )
      .sort();
  }

  try {
    // Never open a network cache root for destructive maintenance.
    if (/^[\\/]{2}/.test(managedRoot)) return;
    const cacheRoot = pathIdentity(managedRoot);
    if (!cacheRoot) return;
    if (!(await fs.promises.lstat(managedRoot)).isDirectory()) return;
    const stamps: PluginCopyEvidenceStamps = new Map();
    const indexPath = path.join(dataRoot, 'plugin-cache-index.json');
    const catalogPath = path.join(dataRoot, 'plugins-cache.json');
    await Promise.all([
      stampPluginCopyEvidencePath(indexPath, stamps),
      stampPluginCopyEvidencePath(catalogPath, stamps),
    ]);
    const [indexHealth, catalogHealth] = await Promise.all([
      readPluginCacheIndexAsync(indexPath),
      'admits' in provider
        ? readPluginCatalogAsync(catalogPath)
        : readPluginCatalogUnobservedAsync(catalogPath),
    ]);
    if (
      indexHealth.state !== 'valid' ||
      indexHealth.recovered ||
      catalogHealth.state !== 'valid' ||
      catalogHealth.recovered
    )
      return;
    const index = indexHealth.data;
    if (
      !index.retired?.some((row) =>
        eligibleRetirement(Date.parse(row.retiredAt), processStartedAt),
      )
    )
      return;
    const references = referenceCollector();
    references.collect(index, true);
    references.collect(catalogHealth.data);
    const {
      readPluginCopyJson,
      readPluginCopyProviderFile,
      readClaudeMarketplaceRegistryEvidence,
      judgesCodexListingComplete,
    } = createPluginCopyEvidenceReader(
      (value) => {
        references.collect(value);
        if ('admits' in provider)
          observePluginCopyReferences(value, managedRoot);
      },
      () => {
        valid = false;
        if ('taint' in provider) provider.taint();
      },
    );
    if ('listCodexPlugins' in provider) {
      // Only a fresh, complete response admits the daemon. A missing CLI or
      // failed probe is unknown, never an affirmative empty registration.
      const listing = await provider.listCodexPlugins();
      if (
        !(await judgesCodexListingComplete(
          listing,
          'plugin/list',
          {
            marketplaceName: `${BRAND.internalName}-curated`,
            manifestPath: path.join(
              dataRoot,
              'curated-plugins',
              'marketplace',
              '.agents',
              'plugins',
              'marketplace.json',
            ),
          },
          stamps,
        ))
      )
        return;
      references.collect(listing);
    }
    const installed = await readPluginCopyProviderFile(
      claude.installedPlugins,
      stamps,
    );
    if (installed.state === 'unknown') return;

    const marketplaces = await readClaudeMarketplaceRegistryEvidence(
      claude.knownMarketplaces,
      stamps,
    );
    if (marketplaces.state === 'unknown') return;
    if ('reconfirmAbsence' in provider && !(await provider.reconfirmAbsence()))
      return;
    const preimages = await damagedPreimageNames();
    for (const name of preimages) {
      // An unreadable preimage might own any copy: leak rather than guess.
      const evidence = await readPluginCopyJson(
        path.join(dataRoot, name),
        (value) =>
          isPluginCopyEvidenceRecord(value) &&
          (name.startsWith('plugin-cache-index.json')
            ? isPluginCopyEvidenceRecord(value.entries)
            : Array.isArray(value.marketplaces)),
        stamps,
      );
      // A listed preimage disappearing is not an affirmative empty inventory.
      if (evidence.state !== 'present') return;
    }
    if (references.uncertain) return;

    const unchanged = async (): Promise<boolean> =>
      (await fs.promises.lstat(managedRoot)).isDirectory() &&
      (await damagedPreimageNames()).join('\n') === preimages.join('\n');
    const retained = await sweepRetiredPluginCopies({
      cacheRoot,
      retired: index.retired,
      processStartedAt,
      pathIdentity,
      protectionIdentity,
      protects: references.protects,
      reconfirm: async () => {
        if (!admitted()) return false;
        if ('reconfirm' in provider)
          return provider.reconfirm(stamps, unchanged);
        for (const [file, stamp] of stamps)
          if ((await currentEvidenceStamp(file)) !== stamp) {
            valid = false;
            return false;
          }
        valid = await unchanged();
        return valid;
      },
      leased: (candidate) => isPluginCopyReadElsewhere(candidate, managedRoot),
      admitted,
      observed: isObservedPluginCopy,
      removeCopy,
    });
    if (retained.length !== index.retired.length) {
      index.retired = retained;
      await options.publish(index);
    }
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT'
    )
      return;
    process.stderr.write(
      `[plugins] Skipping plugin copy sweep: ${String(error)}\n`,
    );
  }
}
