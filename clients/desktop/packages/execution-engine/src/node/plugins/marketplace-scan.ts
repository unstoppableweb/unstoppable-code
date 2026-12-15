import * as fs from 'node:fs';
import * as path from 'node:path';
import { mapWithConcurrency } from '@canopy/core-runtime/node/concurrency';
import type { MarketplaceDiskScanPort } from '@canopy/core-runtime/node/catalog/plugin-cache-store';
import type {
  MarketplaceScanRequest,
  MarketplaceScanSource,
  MarketplaceScanRow,
} from '@canopy/protocol/canopy-core';
import {
  BUILTIN_PLUGIN_MARKETPLACE_ID,
  isCuratedPluginMarketplaceId,
  type AnyPluginsCache,
  type MarketplaceInfo,
  type MarketplaceManifest,
  type MarketplaceProviderStatus,
  type PluginProvider,
  type PluginProviderFacet,
} from '../../types/plugins';
import { parseGitHubSource } from '../../plugin-refs';
import {
  readPluginCatalogUnobservedAsync,
  readPluginCacheIndexAsync,
  type PluginCacheIndex,
} from './catalog-read-health';
import { readPluginJson, scanPluginDetails } from './plugin-scanner';
import {
  type ClaudeEntryIdentityLookup,
  registeredClaudeIdentities,
  claudeManifestIdentities,
  indexClaudeEntryIdentities,
  isLegacyCodexChatPluginMarketplace,
  isPersistedCodexScanOnlyMarketplace,
  normalizeMarketplaceSourceUrl,
  normalizeMarketplaceSourceType,
  normalizeMarketplaceId,
  manifestText,
  manifestAuthor,
  refillCacheIndex,
  providerStatus,
  priorClaudeInstallationOwners,
  readClaudePluginFacet,
  mergeProviderPluginFacets,
  nowIso,
  isRecord,
} from './marketplace-facets';
const MARKETPLACE_REFRESH_CONCURRENCY = 4;
type Registered = MarketplaceScanRequest['known'][number];
type Discovery = Extract<MarketplaceScanRequest, { phase: 'discover' }>;

function marketplaceInfoSourceUrl(
  sourceUrl: string,
  sourceType?: string,
): string {
  if (sourceType === 'codex') {
    return sourceUrl.trim();
  }
  return normalizeMarketplaceSourceUrl(sourceUrl);
}

function marketplaceSourceKey(
  source: Pick<
    MarketplaceScanSource,
    'sourceUrl' | 'sourceType' | 'codexScanOnly'
  >,
): string {
  if (source.codexScanOnly === true || source.sourceType === 'codex') {
    return `codex:${source.sourceUrl.trim().toLowerCase()}`;
  }
  return normalizeMarketplaceSourceUrl(source.sourceUrl).toLowerCase();
}

function mergeMarketplaceScanSource(
  existing: MarketplaceScanSource | undefined,
  incoming: MarketplaceScanSource,
): MarketplaceScanSource {
  if (!existing) {
    return {
      ...incoming,
      sourceType: normalizeMarketplaceSourceType(
        incoming.sourceType,
        incoming.sourceUrl,
      ),
    };
  }

  const sourceUrl = existing.sourceUrl || incoming.sourceUrl;
  const sourceType = normalizeMarketplaceSourceType(
    existing.sourceType ?? incoming.sourceType,
    sourceUrl,
  );
  return {
    id: existing.id,
    sourceUrl,
    knownId: existing.knownId ?? incoming.knownId,
    v1SourceType: existing.v1SourceType ?? incoming.v1SourceType,
    v1InstallLocation: existing.v1InstallLocation ?? incoming.v1InstallLocation,
    v1LastUpdated: existing.v1LastUpdated ?? incoming.v1LastUpdated,
    codexMarketplaceName:
      incoming.codexMarketplaceName ?? existing.codexMarketplaceName,
    codexInstalledRoot:
      incoming.codexInstalledRoot ?? existing.codexInstalledRoot,
    // Later Codex discovery is authoritative over a persisted cache row. This
    // keeps a freshly detected scan-only source sticky without preventing a
    // future manifest from advertising newly added Claude compatibility.
    codexScanOnly: incoming.codexScanOnly ?? existing.codexScanOnly,
    listingIndex: incoming.listingIndex ?? existing.listingIndex,
    sourceType,
  };
}

async function discoverSources(
  request: Discovery,
  cache: AnyPluginsCache | null,
  taint: () => void,
): Promise<MarketplaceScanSource[]> {
  const sources = new Map<string, MarketplaceScanSource>();
  const sourceKeyToSourceId = new Map<string, string>();

  const upsertSource = (source: MarketplaceScanSource): void => {
    const sourceKey = marketplaceSourceKey(source);
    const existingId = sourceKeyToSourceId.get(sourceKey);
    const canMatchCodexMarketplaceName =
      !!source.codexMarketplaceName &&
      !(
        source.codexScanOnly === true &&
        parseGitHubSource(source.codexMarketplaceName)
      );
    const marketplaceNameMatch = canMatchCodexMarketplaceName
      ? Array.from(sources.entries()).find(
          ([, entry]) =>
            entry.codexMarketplaceName === source.codexMarketplaceName ||
            entry.id === source.codexMarketplaceName ||
            entry.knownId === source.codexMarketplaceName,
        )
      : undefined;
    const targetId = existingId ?? marketplaceNameMatch?.[0] ?? source.id;
    const existing = sources.get(targetId);
    sources.set(targetId, mergeMarketplaceScanSource(existing, source));
    sourceKeyToSourceId.set(sourceKey, targetId);
    if (targetId !== source.id) {
      sources.delete(source.id);
    }
  };

  for (const entry of request.known) {
    if (entry.managed) continue;
    upsertSource({
      id: entry.id,
      knownId: entry.id,
      sourceUrl: entry.sourceUrl,
      sourceType: entry.sourceType,
    });
  }
  const knownBySource = new Map<string, string>();
  for (const entry of request.known) {
    if (!knownBySource.has(entry.sourceUrl))
      knownBySource.set(entry.sourceUrl, entry.id);
  }

  for (const marketplace of cache?.version === 2 ? cache.marketplaces : []) {
    const id = marketplace.id;
    if (
      id === BUILTIN_PLUGIN_MARKETPLACE_ID ||
      isCuratedPluginMarketplaceId(id) ||
      isLegacyCodexChatPluginMarketplace(marketplace)
    ) {
      continue;
    }
    const sourceUrl = marketplace.sourceUrl || id;

    upsertSource({
      id,
      sourceUrl,
      knownId: knownBySource.get(normalizeMarketplaceSourceUrl(sourceUrl)),
      codexMarketplaceName: marketplace.providerStatus?.codex?.marketplaceName,
      codexInstalledRoot: marketplace.providerStatus?.codex?.installLocation,
      codexScanOnly: isPersistedCodexScanOnlyMarketplace(marketplace)
        ? true
        : undefined,
      sourceType: marketplace.sourceType,
    });
  }

  for (const marketplace of cache?.version === 1 ? cache.marketplaces : []) {
    const id = marketplace.id;
    if (
      id === BUILTIN_PLUGIN_MARKETPLACE_ID ||
      isCuratedPluginMarketplaceId(id) ||
      isLegacyCodexChatPluginMarketplace(marketplace)
    ) {
      continue;
    }
    const sourceUrl = marketplace.sourceUrl || id;

    upsertSource({
      id,
      sourceUrl,
      knownId: knownBySource.get(normalizeMarketplaceSourceUrl(sourceUrl)),
      v1SourceType: marketplace.sourceType,
      v1InstallLocation: marketplace.installLocation,
      v1LastUpdated: marketplace.lastUpdated,
    });
  }

  for (const listing of request.listings) {
    const root = listing.installedRoot;
    const metadata = root
      ? await readEvidence(
          path.join(root, '.codex-marketplace-install.json'),
          taint,
          true,
        )
      : null;
    const source =
      isRecord(metadata) && typeof metadata.source === 'string'
        ? metadata.source
        : undefined;
    if (metadata !== null && source === undefined) taint();
    const sourceUrl =
      source !== undefined
        ? normalizeMarketplaceSourceUrl(source)
        : listing.name;
    upsertSource({
      id:
        source !== undefined ? normalizeMarketplaceId(sourceUrl) : listing.name,
      sourceUrl,
      sourceType:
        source === undefined
          ? 'codex'
          : normalizeMarketplaceSourceType(
              isRecord(metadata) && typeof metadata.source_type === 'string'
                ? metadata.source_type
                : 'codex',
              source,
            ),
      codexMarketplaceName: listing.name,
      codexInstalledRoot: root,
      listingIndex: listing.index,
      codexScanOnly:
        source === undefined ||
        !root ||
        !fs.existsSync(path.join(root, '.claude-plugin', 'marketplace.json')),
    });
  }
  return Array.from(sources.values());
}

async function readEvidence(
  file: string,
  taint: () => void,
  optional = false,
): Promise<unknown> {
  try {
    const handle = await fs.promises.open(
      file,
      fs.constants.O_RDONLY | fs.constants.O_NONBLOCK,
    );
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > 16 * 1024 * 1024)
        throw new Error('Invalid marketplace file');
      const bytes = await handle.readFile();
      let text: string;
      try {
        text = new TextDecoder('utf-8', {
          fatal: true,
          ignoreBOM: true,
        }).decode(bytes);
      } catch {
        taint();
        text = bytes.toString('utf8');
      }
      return JSON.parse(text);
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (!optional || !isRecord(error) || error.code !== 'ENOENT') taint();
    return null;
  }
}

interface Snapshot {
  catalog: AnyPluginsCache | null;
  identities: ClaudeEntryIdentityLookup;
  index: PluginCacheIndex;
  recovered: boolean;
  manifest: (root: string) => Promise<MarketplaceManifest | null>;
}

async function snapshot(
  dataRoot: string,
  catalog: AnyPluginsCache | null,
  known: Registered[],
  taint: () => void,
): Promise<Snapshot> {
  const byRoot = new Map<string, Promise<MarketplaceManifest | null>>();
  const manifest = (root: string): Promise<MarketplaceManifest | null> => {
    const prior = byRoot.get(root);
    if (prior) return prior;
    const pending = readEvidence(
      path.join(root, '.claude-plugin', 'marketplace.json'),
      taint,
    ).then((value): MarketplaceManifest | null => {
      if (isMarketplaceManifest(value)) return value;
      taint();
      return null;
    });
    byRoot.set(root, pending);
    return pending;
  };
  const manifests = await mapWithConcurrency(
    known,
    MARKETPLACE_REFRESH_CONCURRENCY,
    async (entry) => {
      const current = await manifest(entry.installLocation);
      return current
        ? { id: entry.id, entries: claudeManifestIdentities(entry.id, current) }
        : null;
    },
  );
  const index = await readPluginCacheIndexAsync(
    path.join(dataRoot, 'plugin-cache-index.json'),
  );
  const recovered = index.state !== 'absent' && !!index.recovered;
  if (recovered) taint();
  return {
    catalog,
    identities: registeredClaudeIdentities(manifests, catalog, true),
    index: index.state === 'absent' ? { version: 1, entries: {} } : index.data,
    recovered,
    manifest,
  };
}

function isMarketplaceManifest(value: unknown): value is MarketplaceManifest {
  return isRecord(value) && Array.isArray(value.plugins);
}

async function scanClaudeMarketplace(input: {
  id: string;
  entry?: Registered;
  snapshot: Snapshot;
}): Promise<{
  facets: PluginProviderFacet[];
  status: MarketplaceProviderStatus;
  name?: string;
  description?: string;
  ownerName?: string;
  sourceUrl?: string;
  installLocation?: string;
  lastUpdated?: string;
}> {
  const { id, entry } = input;
  if (!entry?.installLocation || !fs.existsSync(entry.installLocation)) {
    return {
      facets: [],
      status: providerStatus('claude', {
        accepted: false,
        error: entry
          ? 'Claude marketplace install location is missing.'
          : undefined,
      }),
    };
  }

  const manifestPath = path.join(
    entry.installLocation,
    '.claude-plugin',
    'marketplace.json',
  );
  const manifest = await input.snapshot.manifest(entry.installLocation);
  if (!manifest || !Array.isArray(manifest.plugins)) {
    return {
      facets: [],
      status: providerStatus('claude', {
        accepted: true,
        pluginCount: 0,
        marketplacePath: manifestPath,
        installLocation: entry.installLocation,
        error: 'No Claude plugins were detected.',
      }),
      sourceUrl: entry.sourceUrl,
      installLocation: entry.installLocation,
      lastUpdated: manifestText(entry.lastUpdated),
    };
  }

  const { catalog, identities: registered, index, recovered } = input.snapshot;
  const identities = indexClaudeEntryIdentities([
    ...registered.entries,
    ...claudeManifestIdentities(id, manifest),
  ]);
  const cacheIndex = recovered
    ? refillCacheIndex(index, identities, catalog)
    : index;
  const priorInstallationOwners = priorClaudeInstallationOwners(
    id,
    catalog?.version === 2 ? catalog.marketplaces : [],
    identities,
    cacheIndex,
  );
  const facets = (
    await mapWithConcurrency(
      manifest.plugins,
      MARKETPLACE_REFRESH_CONCURRENCY,
      (pluginEntry) =>
        readClaudePluginFacet({
          marketplaceId: id,
          marketplaceInstallDir: entry.installLocation,
          pluginEntry,
          cacheIndex,
          identities,
          priorInstallationOwners,
        }),
    )
  ).filter((facet): facet is PluginProviderFacet => facet !== null);

  return {
    facets,
    status: providerStatus('claude', {
      accepted: true,
      pluginCount: facets.length,
      marketplaceName: manifestText(manifest.name) || id,
      marketplacePath: manifestPath,
      installLocation: entry.installLocation,
      error:
        facets.length === 0 ? 'No Claude plugins were detected.' : undefined,
    }),
    name: manifestText(manifest.name) || id,
    description: manifestText(manifest.description) || '',
    ownerName: manifestText(manifest.owner?.name)?.trim() || undefined,
    sourceUrl: entry.sourceUrl,
    installLocation: entry.installLocation,
    lastUpdated: manifestText(entry.lastUpdated),
  };
}

function codexFacets(
  input: MarketplaceScanRow['codex'],
): PluginProviderFacet[] {
  if (!input.accepted) return [];
  return input.locations.map((location) => {
    const manifest = readPluginJson(
      path.join(location.installRoot, '.codex-plugin', 'plugin.json'),
    );
    return {
      provider: 'codex',
      mode: 'native',
      name: manifestText(manifest?.name) ?? location.pluginName,
      displayName: location.displayName,
      description:
        manifestText(manifest?.description) || location.description || '',
      version: manifestText(manifest?.version) || location.version || '',
      author: manifestAuthor(manifest?.author) || location.author || '',
      category: location.category ?? '',
      homepage: manifestText(manifest?.homepage) || location.homepage || '',
      logoUrl: location.logoUrl,
      installLocation: location.installRoot,
      sourcePath: location.installRoot,
      marketplacePath: input.marketplacePath,
      details: scanPluginDetails(location.installRoot, manifest, {
        manifestKind: 'codex',
      }),
    };
  });
}

async function assembleMarketplace(
  input: MarketplaceScanRow,
  state: Snapshot,
): Promise<MarketplaceInfo> {
  const claude = await scanClaudeMarketplace({
    id: input.id,
    entry: input.knownEntry,
    snapshot: state,
  });
  const { locations, ...facts } = input.codex;
  const codex = {
    ...facts,
    facets: codexFacets(input.codex),
    status: providerStatus('codex', {
      ...facts,
      pluginCount: facts.accepted ? locations.length : 0,
    }),
  };
  if (!input.claude.accepted) {
    claude.status = providerStatus('claude', {
      ...claude.status,
      accepted: false,
      pluginCount: 0,
      error: input.claude.error ?? claude.status.error,
    });
    claude.facets = [];
  }
  const plugins = mergeProviderPluginFacets({
    marketplaceId: input.id,
    claudePlugins: claude.facets,
    codexPlugins: codex.facets,
  });
  const validProviders: PluginProvider[] = [
    ...(claude.status.state === 'valid' ? (['claude'] as const) : []),
    ...(codex.status.state === 'valid' ? (['codex'] as const) : []),
  ];
  const installLocation =
    claude.installLocation ??
    codex.installLocation ??
    input.codexInstalledRoot ??
    input.knownEntry?.installLocation ??
    '';
  return {
    id: input.id,
    name: claude.name ?? codex.name ?? input.id,
    description: claude.description ?? '',
    ...(claude.ownerName ? { ownerName: claude.ownerName } : {}),
    sourceType: input.sourceType ?? input.knownEntry?.sourceType ?? 'github',
    sourceUrl: claude.sourceUrl
      ? claude.sourceUrl
      : marketplaceInfoSourceUrl(input.sourceUrl, input.sourceType),
    installLocation,
    lastUpdated: claude.lastUpdated ?? nowIso(),
    pluginCount: plugins.length,
    plugins,
    providerStatus: {
      claude: claude.status,
      codex: codex.status,
    },
    validProviders,
  };
}

export function createMarketplaceDiskScan(
  dataRoot: string,
): MarketplaceDiskScanPort {
  return {
    async scan(request) {
      let tainted = false;
      const taint = (): void => {
        tainted = true;
      };
      const read = await readPluginCatalogUnobservedAsync(
        path.join(dataRoot, 'plugins-cache.json'),
      );
      const cache = read.state === 'absent' ? null : read.data;
      if (read.state !== 'absent' && read.recovered) taint();
      if (request.phase === 'discover') {
        const sources = await discoverSources(request, cache, taint);
        return { tainted, reply: { phase: 'discover', sources } };
      }
      const state = await snapshot(dataRoot, cache, request.known, taint);
      const marketplaces = await mapWithConcurrency(
        request.rows,
        MARKETPLACE_REFRESH_CONCURRENCY,
        (row) => assembleMarketplace(row, state),
      );
      return {
        tainted,
        reply: {
          phase: 'assemble',
          catalog: { version: 2, lastRefreshed: '', marketplaces },
        },
      };
    },
  };
}
