import * as path from 'path';
import { BRAND } from '@canopy/brand/current';
import {
  observePluginCatalog,
  isPluginCatalogObservationCurrent,
} from './plugin-catalog-store';
import {
  CURATED_PLUGIN_MARKETPLACE_ID,
  CURATED_PLUGIN_MARKETPLACE_SOURCE_URL,
  type MarketplaceInfo,
  type MarketplaceManifest,
  type MarketplacePluginEntry,
  type MarketplaceProviderStatus,
  type PluginInfo,
  type PluginProvider,
  type PluginProviderFacet,
} from '@canopy/execution-engine/types/plugins';
import { safeReadJson } from '../lib/fs-utils';
import {
  readPluginCopyJsonWithRecovery,
  isPluginCopyEvidenceRecord,
} from './plugin-copy-provider-evidence';
import { withCuratedPluginDisplay } from './curated-plugin-display';
import {
  getCuratedPluginsMarketplaceDir,
  getCuratedPluginsSyncLockFilePath,
} from '../lib/paths';
import {
  getCuratedPluginMarketplaceName,
  recoverCuratedPluginPromotions,
} from './curated-plugin-sync';

export interface CuratedCodexMarketplacePluginEntry {
  tryNowPrompt?: string;
  name?: string;
  source?: { source?: string; path?: string } | string;
  category?: string;
}

interface CuratedCodexMarketplaceManifest {
  name?: string;
  interface?: { displayName?: string };
  plugins?: CuratedCodexMarketplacePluginEntry[];
}

export interface CuratedMarketplaceScanDeps {
  readClaudeFacets(input: {
    marketplaceId: string;
    marketplaceInstallDir: string;
    pluginEntries: MarketplacePluginEntry[];
  }): PluginProviderFacet[] | Promise<PluginProviderFacet[]>;
  readCodexFacets(input: {
    marketplaceRoot: string;
    marketplacePath: string;
    pluginEntries: CuratedCodexMarketplacePluginEntry[];
  }): Promise<PluginProviderFacet[]>;
  mergeProviderPluginFacets(input: {
    marketplaceId: string;
    claudePlugins: PluginProviderFacet[];
    codexPlugins: PluginProviderFacet[];
  }): PluginInfo[];
  providerStatus(
    provider: PluginProvider,
    input: Partial<MarketplaceProviderStatus>,
  ): MarketplaceProviderStatus;
  readInstallStatuses(input: {
    plugins: PluginInfo[];
    marketplaceName: string;
  }): Promise<PluginInfo[]>;
}

const CURATED_MARKETPLACE_SCAN_TTL_MS = 30_000;
let curatedMarketplaceScanCache: {
  scannedAt: number;
  observation: ReturnType<typeof observePluginCatalog>;
  marketplace: MarketplaceInfo | null;
} | null = null;
let curatedScanGeneration = 0;

export function invalidateCuratedMarketplaceScanCache(): void {
  curatedScanGeneration += 1;
  curatedMarketplaceScanCache = null;
}

function getCuratedMarketplaceDisplayName(): string {
  return `${BRAND.displayName} Curated Marketplace`;
}

function getCuratedClaudeManifestPath(root: string): string {
  return path.join(root, '.claude-plugin', 'marketplace.json');
}

function getCuratedCodexManifestPath(root: string): string {
  return path.join(root, '.agents', 'plugins', 'marketplace.json');
}

interface CuratedPluginsSyncLockSummary {
  syncedAt?: unknown;
}

function readCuratedSyncedAt(): string {
  const lock = safeReadJson<CuratedPluginsSyncLockSummary>(
    getCuratedPluginsSyncLockFilePath(),
  );
  if (lock && typeof lock.syncedAt === 'string' && lock.syncedAt.length > 0) {
    return lock.syncedAt;
  }
  return new Date().toISOString();
}

export async function scanCuratedMarketplace(
  deps: CuratedMarketplaceScanDeps,
): Promise<MarketplaceInfo | null> {
  await recoverCuratedPluginPromotions();
  if (
    curatedMarketplaceScanCache &&
    isPluginCatalogObservationCurrent(
      curatedMarketplaceScanCache.observation,
    ) &&
    Date.now() - curatedMarketplaceScanCache.scannedAt <
      CURATED_MARKETPLACE_SCAN_TTL_MS
  ) {
    return structuredClone(curatedMarketplaceScanCache.marketplace);
  }
  for (;;) {
    const generation = curatedScanGeneration;
    const observation = observePluginCatalog();
    const marketplace = await scanCuratedMarketplaceUncached(deps);
    if (
      generation !== curatedScanGeneration ||
      !isPluginCatalogObservationCurrent(observation)
    )
      continue;
    curatedMarketplaceScanCache = {
      scannedAt: Date.now(),
      marketplace,
      observation,
    };
    return structuredClone(marketplace);
  }
}

export function readCuratedMarketplaceFiles(
  deps: CuratedMarketplaceScanDeps,
): Promise<MarketplaceInfo | null> {
  return scanCuratedMarketplaceUncached({
    ...deps,
    readInstallStatuses: ({ plugins }) => Promise.resolve(plugins),
  });
}

function readCuratedCodexManifest(
  file: string,
): Promise<CuratedCodexMarketplaceManifest | null> {
  const accepts = (value: unknown): value is CuratedCodexMarketplaceManifest =>
    isPluginCopyEvidenceRecord(value) && Array.isArray(value.plugins);
  return readPluginCopyJsonWithRecovery(file, accepts);
}

export function curatedCodexManifestPath(): string {
  return getCuratedCodexManifestPath(getCuratedPluginsMarketplaceDir());
}

async function scanCuratedMarketplaceUncached(
  deps: CuratedMarketplaceScanDeps,
): Promise<MarketplaceInfo | null> {
  const root = getCuratedPluginsMarketplaceDir();
  const claudeManifestPath = getCuratedClaudeManifestPath(root);
  const codexManifestPath = getCuratedCodexManifestPath(root);
  const acceptsClaude = (value: unknown): value is MarketplaceManifest =>
    isPluginCopyEvidenceRecord(value) && Array.isArray(value.plugins);
  const [claudeManifest, codexManifest] = await Promise.all([
    readPluginCopyJsonWithRecovery(claudeManifestPath, acceptsClaude),
    readCuratedCodexManifest(codexManifestPath),
  ]);
  const claudeEntries =
    claudeManifest && Array.isArray(claudeManifest.plugins)
      ? claudeManifest.plugins
      : [];
  const codexEntries =
    codexManifest && Array.isArray(codexManifest.plugins)
      ? codexManifest.plugins
      : [];
  if (claudeEntries.length === 0 && codexEntries.length === 0) {
    return null;
  }

  const claudeFacets = await deps.readClaudeFacets({
    marketplaceId: CURATED_PLUGIN_MARKETPLACE_ID,
    marketplaceInstallDir: root,
    pluginEntries: claudeEntries,
  });
  const codexFacets = await deps.readCodexFacets({
    marketplaceRoot: root,
    marketplacePath: codexManifestPath,
    pluginEntries: codexEntries,
  });
  const merged = deps.mergeProviderPluginFacets({
    marketplaceId: CURATED_PLUGIN_MARKETPLACE_ID,
    claudePlugins: claudeFacets,
    codexPlugins: codexFacets,
  });
  if (merged.length === 0) {
    return null;
  }

  const marketplaceName = getCuratedPluginMarketplaceName();
  const recommendedPluginNames = new Set(
    claudeEntries
      .filter(
        (entry) =>
          typeof entry?.name === 'string' && entry.recommended === true,
      )
      .map((entry) => entry.name.toLowerCase()),
  );
  const tryNowPrompts = new Map(
    [...codexEntries, ...claudeEntries].flatMap((entry) =>
      typeof entry?.name === 'string' && typeof entry.tryNowPrompt === 'string'
        ? [[entry.name.toLowerCase(), entry.tryNowPrompt] as const]
        : [],
    ),
  );
  const plugins: PluginInfo[] = (
    await deps.readInstallStatuses({ plugins: merged, marketplaceName })
  ).map((plugin) => ({
    ...plugin,
    curated: true,
    ...(tryNowPrompts.has(plugin.name.toLowerCase())
      ? { tryNowPrompt: tryNowPrompts.get(plugin.name.toLowerCase()) }
      : {}),
    recommended: recommendedPluginNames.has(plugin.name.toLowerCase()),
  }));

  const claudeStatus = deps.providerStatus('claude', {
    accepted: claudeManifest !== null,
    pluginCount: claudeFacets.length,
    marketplaceName:
      typeof claudeManifest?.name === 'string'
        ? claudeManifest.name
        : marketplaceName,
    marketplacePath: claudeManifestPath,
    installLocation: root,
    error:
      claudeManifest !== null && claudeFacets.length === 0
        ? 'No Claude plugins were detected.'
        : undefined,
  });
  const codexStatus = deps.providerStatus('codex', {
    accepted: codexManifest !== null,
    pluginCount: codexFacets.length,
    marketplaceName:
      typeof codexManifest?.name === 'string'
        ? codexManifest.name
        : marketplaceName,
    marketplacePath: codexManifestPath,
    installLocation: root,
    error:
      codexManifest !== null && codexFacets.length === 0
        ? 'No Codex plugins were detected.'
        : undefined,
  });
  const validProviders: PluginProvider[] = [
    ...(claudeStatus.state === 'valid' ? (['claude'] as const) : []),
    ...(codexStatus.state === 'valid' ? (['codex'] as const) : []),
  ];
  return {
    id: CURATED_PLUGIN_MARKETPLACE_ID,
    name: getCuratedMarketplaceDisplayName(),
    description: `Curated plugins synced from the ${BRAND.displayName} catalog.`,
    sourceType: 'curated',
    sourceUrl: CURATED_PLUGIN_MARKETPLACE_SOURCE_URL,
    installLocation: root,
    lastUpdated: readCuratedSyncedAt(),
    builtIn: false,
    curated: true,
    removable: false,
    pluginCount: plugins.length,
    plugins: await Promise.all(plugins.map(withCuratedPluginDisplay)),
    providerStatus: {
      claude: claudeStatus,
      codex: codexStatus,
    },
    validProviders,
  };
}

export async function mergeCuratedMarketplace(
  marketplaces: MarketplaceInfo[],
  deps: CuratedMarketplaceScanDeps,
): Promise<MarketplaceInfo[]> {
  const scanned = await scanCuratedMarketplace(deps);
  const withoutCurated = marketplaces.filter(
    (marketplace) => marketplace.id !== CURATED_PLUGIN_MARKETPLACE_ID,
  );
  return scanned ? [...withoutCurated, scanned] : withoutCurated;
}
