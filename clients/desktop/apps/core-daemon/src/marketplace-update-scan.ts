import { access } from 'node:fs/promises';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import type {
  MarketplaceProviderOutcome,
  MarketplaceRecord,
  MarketplaceScanPort,
  StoredPluginCatalog,
} from '@canopy/core-runtime/node/catalog/marketplace-service';
import {
  normalizeMarketplaceSourceType,
  normalizeMarketplaceSourceUrl,
} from '@canopy/execution-engine/node/plugins/marketplace-facets';
import type { createMarketplaceDiskScan } from '@canopy/execution-engine/node/plugins/marketplace-scan';
import type { MarketplaceScanRow } from '@canopy/protocol/canopy-core';
import type { PluginInfo } from '@canopy/protocol/plugins';

/*
 * CAN-9911 S3: what an explicit marketplace update reads from disk before
 * and after its provider legs, as Electron main's updateMarketplaceUnlocked
 * reads Claude's registry and the stored row. No provider runs here.
 */

type KnownEntry = Extract<MarketplaceScanRow['knownEntry'], object>;

// Main's NON_GIT_CODEX_MARKETPLACE_SOURCE_TYPES: Codex upgrades Git only.
const NON_GIT_SOURCE_TYPES = new Set([
  'codex',
  'local',
  'directory',
  'builtin',
  'curated',
]);

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value ? value : undefined;

const isStructuralFailure = (error?: string): boolean =>
  !!error &&
  /((?:did not contain|missing)[^\n]*\.codex-plugin\/plugin\.json|no Codex plugins (?:were )?detected|did not report any plugins)/i.test(
    error,
  );

/** The `plugin/list` fields the scan reads. */
export interface CodexListing {
  readonly name: string;
  readonly path: string | null;
  readonly plugins: readonly {
    readonly name: string;
    readonly source: { readonly type: string; readonly path?: string };
  }[];
}

// Main's codexMarketplaceRootFromPath: the checkout holding the manifest.
function checkoutRoot(manifest: string): string {
  const dir = dirname(manifest);
  if (basename(dir) === 'plugins' && basename(dirname(dir)) === '.agents')
    return dirname(dirname(dir));
  return basename(dir) === '.claude-plugin' ? dirname(dir) : dir;
}

/** Main's resolveCodexPluginInstallRoots: local roots inside the checkout with a Codex manifest. */
async function nativeRoots(
  entry: CodexListing | undefined,
  fallbackRoot: string | undefined,
): Promise<MarketplaceScanRow['codex']['locations']> {
  const root = entry?.path ? checkoutRoot(entry.path) : fallbackRoot;
  if (!root || !isAbsolute(root)) return [];
  const found = await Promise.all(
    (entry?.plugins ?? []).map(async ({ name: pluginName, source }) => {
      if (source.type !== 'local' || !source.path) return [];
      const installRoot = resolve(root, source.path);
      const inside = relative(root, installRoot);
      if (
        inside === '..' ||
        inside.startsWith(`..${sep}`) ||
        isAbsolute(inside)
      )
        return [];
      return access(join(installRoot, '.codex-plugin', 'plugin.json')).then(
        () => [{ pluginName, installRoot }],
        () => [],
      );
    }),
  );
  return found.flat();
}

type Plugin = Pick<PluginInfo, 'name' | 'providerSupport' | 'facets'>;

/** Main's mergePreservedCacheState for one row against the latest catalog. */
function mergePreservedCodexCompatibility(
  next: readonly MarketplaceRecord[],
  previous: StoredPluginCatalog | null,
): readonly MarketplaceRecord[] {
  if (previous?.version !== 2) return next;
  return next.map((row) => {
    const before = previous.marketplaces.find(({ id }) => id === row.id);
    const prior = new Map(
      ((before?.plugins ?? []) as Plugin[]).map((plugin) => [
        plugin.name.toLowerCase(),
        plugin.facets.codexCompatibility,
      ]),
    );
    let changed = false;
    const plugins = (row.plugins as Plugin[]).map((plugin) => {
      const codexCompatibility = prior.get(plugin.name.toLowerCase());
      if (
        plugin.facets.codex ||
        plugin.facets.codexCompatibility ||
        !codexCompatibility
      )
        return plugin;
      changed = true;
      return {
        ...plugin,
        providerSupport: { ...plugin.providerSupport, codex: 'compat' },
        facets: { ...plugin.facets, codexCompatibility },
      };
    });
    return changed ? { ...row, plugins } : row;
  });
}

export function createMarketplaceUpdateScan(deps: {
  /** Claude's registrations, read fresh on every call. */
  readonly known: () => Promise<KnownEntry[]>;
  /** Codex's `plugin/list` marketplaces. */
  readonly codexList: () => Promise<readonly CodexListing[]>;
  readonly disk: ReturnType<typeof createMarketplaceDiskScan>;
}): Pick<
  MarketplaceScanPort,
  'updateFacts' | 'assembleUpdated' | 'mergePreserved'
> {
  // Main's codexScanFacts for an update: the registered name survives a
  // refused upgrade or a failed listing, so the retry upgrades again.
  const codexFacts = async (
    outcome: MarketplaceProviderOutcome,
    existing: MarketplaceRecord | null,
  ): Promise<MarketplaceScanRow['codex']> => {
    const prior = existing?.providerStatus.codex;
    const name =
      outcome.marketplaceName ??
      text(prior?.marketplaceName) ??
      text(existing?.name);
    const error = outcome.alreadySatisfied ? undefined : outcome.error;
    const preservedInvalid =
      outcome.structurallyInvalidAtRevision ??
      outcome.structuralRevisionFallback;
    if (!name)
      return {
        accepted: false,
        locations: [],
        ...(error && { error }),
        ...(preservedInvalid && {
          structurallyInvalidAtRevision: preservedInvalid,
        }),
      };
    const installLocation = text(prior?.installLocation);
    let entry: CodexListing | undefined;
    try {
      entry = (await deps.codexList()).find((listed) => listed.name === name);
    } catch (failure) {
      return {
        accepted: false,
        marketplaceName: name,
        locations: [],
        error: failure instanceof Error ? failure.message : String(failure),
        ...(preservedInvalid && {
          structurallyInvalidAtRevision: preservedInvalid,
        }),
      };
    }
    const locations = outcome.accepted
      ? await nativeRoots(entry, installLocation)
      : [];
    const detail =
      error ??
      (locations.length === 0 ? 'No Codex plugins were detected.' : undefined);
    const structuralEvidence =
      isStructuralFailure(error) ||
      (outcome.accepted && entry !== undefined && entry.plugins.length === 0);
    const invalid =
      outcome.structurallyInvalidAtRevision ??
      (structuralEvidence ? outcome.structuralFailureRevision : undefined) ??
      (locations.length > 0 ? undefined : outcome.structuralRevisionFallback);
    return {
      accepted: outcome.accepted,
      marketplaceName: name,
      locations,
      ...(entry?.path && { marketplacePath: entry.path }),
      ...(installLocation && { installLocation }),
      ...(detail && { error: detail }),
      ...(invalid && { structurallyInvalidAtRevision: invalid }),
    };
  };
  const bySource = (
    known: readonly KnownEntry[],
    sourceUrl: string | undefined,
  ): KnownEntry | undefined => {
    const normalized = normalizeMarketplaceSourceUrl(sourceUrl);
    return known.find((entry) => entry.sourceUrl === normalized);
  };
  return {
    updateFacts: async (id, existing) => {
      const known = await deps.known();
      const match =
        (existing ? bySource(known, existing.sourceUrl) : undefined) ??
        known.find((entry) => entry.id === id);
      if (!existing && !match) return null;
      const sourceUrl = existing?.sourceUrl || match?.sourceUrl || id;
      const claude = existing?.providerStatus.claude;
      const codex = existing?.providerStatus.codex;
      return {
        sourceUrl,
        claudeRegistered: !!match,
        claudeName: match?.id ?? text(claude?.marketplaceName) ?? id,
        codexStructurallyDeregistered: !!text(
          codex?.structurallyInvalidAtRevision,
        ),
        codexRegistered:
          codex?.accepted === true || !!text(codex?.marketplaceName),
        codexName: text(codex?.marketplaceName) ?? existing?.name ?? id,
        codexUpgradeable: !NON_GIT_SOURCE_TYPES.has(
          normalizeMarketplaceSourceType(text(existing?.sourceType), sourceUrl),
        ),
        codexScanOnly:
          existing?.sourceType === 'codex' ||
          claude?.error === 'Marketplace is available only through Codex.',
      };
    },
    assembleUpdated: async ({ id, existing, facts, outcomes }) => {
      const known = await deps.known();
      const knownEntry =
        bySource(known, facts.sourceUrl) ??
        (facts.claudeRegistered
          ? known.find((entry) => entry.id === facts.claudeName)
          : undefined);
      const codex = await codexFacts(outcomes.codex, existing);
      const sourceType = text(existing?.sourceType);
      const codexRoot = text(existing?.providerStatus.codex.installLocation);
      const { claude } = outcomes;
      const { reply } = await deps.disk.scan({
        phase: 'assemble',
        known,
        rows: [
          {
            id,
            sourceUrl: facts.sourceUrl,
            ...(sourceType && { sourceType }),
            ...(knownEntry && { knownEntry }),
            ...(codexRoot && { codexInstalledRoot: codexRoot }),
            claude: {
              accepted: claude.accepted,
              ...(claude.error && { error: claude.error }),
            },
            codex,
          },
        ],
      });
      const row =
        reply.phase === 'assemble'
          ? (reply.catalog as StoredPluginCatalog).marketplaces[0]
          : undefined;
      if (!row) throw new Error('Marketplace not found.');
      return row;
    },
    mergePreserved: mergePreservedCodexCompatibility,
  };
}
