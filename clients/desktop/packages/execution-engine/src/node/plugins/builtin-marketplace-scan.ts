import * as path from 'node:path';
import { BRAND } from '@canopy/brand/current';
import { mapWithConcurrency } from '@canopy/core-runtime/node/concurrency';
import { isPathInside } from '@canopy/core-runtime/node/path-safety';
import {
  BUILTIN_PLUGIN_MARKETPLACE_ID,
  BUILTIN_PLUGIN_MARKETPLACE_SOURCE_URL,
  isCuratedPluginMarketplaceId,
  type AnyPluginsCache,
  type BuiltInPluginInstallStatus,
  type BuiltInProviderInstallStatus,
  type MarketplaceInfo,
  type MarketplaceManifest,
  type MarketplaceProviderStatus,
  type PluginInfo,
  type PluginManifest,
  type PluginProvider,
  type PluginProviderFacet,
} from '../../types/plugins';
import type { PluginListResponse } from '../codex-runtime/generated/v2/PluginListResponse';
import type { PluginCacheIndex } from './catalog-read-health';
import {
  type ClaudeEntryIdentityLookup,
  claudeManifestIdentities,
  indexClaudeEntryIdentities,
  manifestAuthor,
  manifestText,
  mergeProviderPluginFacets,
  nowIso,
  priorClaudeInstallationOwners,
  providerStatus,
  readClaudePluginFacet,
  isRecord,
} from './marketplace-facets';
import {
  claudeInstalledPluginsMap,
  installPathOf,
  isPluginInstallRoot,
  isUserScopedInstall,
} from '../claude/claude-enabled-plugins';
import { scanPluginDetails } from './plugin-scanner';

/*
 * CAN-9911 I2: the built-in marketplace scan, its manifest readers, the
 * provider install-status reads and the install-error carry-forward, moved
 * from Electron main's plugin-service.ts so core-daemon builds the same row.
 * Each process binds the host: main keeps its recovering evidence reads,
 * curated roots and receipts; the daemon reads, never registers.
 */

export const MARKETPLACE_REFRESH_CONCURRENCY = 4;

/** The built-in marketplace's provider name and labels for the running brand. */
export function builtInMarketplaceBrandNames(): Pick<
  BuiltInMarketplaceScanHost,
  | 'builtInMarketplaceName'
  | 'builtInMarketplaceDisplayName'
  | 'brandDisplayName'
> {
  return {
    builtInMarketplaceName: () => `${BRAND.internalName}-plugins`,
    builtInMarketplaceDisplayName: () => `${BRAND.displayName} Marketplace`,
    brandDisplayName: () => BRAND.displayName,
  };
}

export type CodexPluginList = PluginListResponse;
export type CodexPluginListResult =
  | { success: true; data: CodexPluginList }
  | { success: false; error: string };

export interface CodexMarketplaceManifestPluginEntry {
  name?: string;
  source?: { source?: string; path?: string } | string;
  category?: string;
}

export interface CodexMarketplaceManifest {
  name?: string;
  interface?: { displayName?: string };
  plugins?: CodexMarketplaceManifestPluginEntry[];
}

/** What each process calls; main keeps its cached wrappers around these. */
export interface BuiltInMarketplaceScan {
  readClaudeMarketplaceManifest(
    file: string,
  ): Promise<MarketplaceManifest | null>;
  readCodexMarketplaceManifest(
    file: string,
  ): Promise<CodexMarketplaceManifest | null>;
  readCodexLocalPluginFacet(args: {
    marketplaceRoot: string;
    marketplacePath: string;
    pluginEntry: CodexMarketplaceManifestPluginEntry;
  }): PluginProviderFacet | null;
  readClaudeBuiltInPluginInstallStatus(
    pluginName: string,
    version?: string,
    marketplaceName?: string,
  ): BuiltInProviderInstallStatus;
  readCodexBuiltInPluginInstallStatus(
    pluginName: string,
    version?: string,
    pluginListResult?: CodexPluginListResult,
    marketplaceName?: string,
  ): Promise<BuiltInProviderInstallStatus>;
  withManagedPluginInstallStatus(
    plugins: PluginInfo[],
    marketplaceName: string,
  ): Promise<PluginInfo[]>;
  scanBuiltInMarketplaceUncached(
    claudeEntryIdentities?: ClaudeEntryIdentityLookup,
    knownCatalog?: AnyPluginsCache | null,
  ): Promise<MarketplaceInfo | null>;
}

export interface BuiltInMarketplaceScanHost {
  builtInMarketplaceName(): string;
  builtInMarketplaceDisplayName(): string;
  brandDisplayName(): string;
  bundledPluginsDir(): string;
  bundledClaudeManifestPath(): string;
  bundledCodexManifestPath(): string;
  /** Unset where the curated marketplace is not served (core-daemon). */
  curatedMarketplaceName(): string | undefined;
  curatedMarketplaceDir(): string | undefined;
  claudeInstalledPluginsPath(): string;
  claudeSettingsPath(): string;
  listCodexPlugins(): Promise<CodexPluginList>;
  /** The host's own synchronous reads (main counts them on its thread). */
  readJsonSync<T>(file: string): T | null;
  pathExists(file: string): boolean;
  readManifestJson<T>(
    file: string,
    accepts: (value: unknown) => value is T,
  ): Promise<T | null>;
  readCatalog(): Promise<AnyPluginsCache | null>;
  readClaudeEntryIdentities(
    catalog?: AnyPluginsCache | null,
  ): Promise<ClaudeEntryIdentityLookup>;
  readCacheIndex(
    identities?: ClaudeEntryIdentityLookup,
    catalog?: AnyPluginsCache | null,
  ): Promise<PluginCacheIndex>;
  resolveCuratedActiveRoots?(
    plugins: PluginInfo[],
    codexResult: CodexPluginListResult | undefined,
  ): Promise<void>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isPluginCopyEvidenceRecord(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPluginCopyManifest(
  value: unknown,
): value is Record<string, unknown> & { plugins: unknown[] } {
  return isPluginCopyEvidenceRecord(value) && Array.isArray(value.plugins);
}

export function createBuiltInMarketplaceScan(
  host: BuiltInMarketplaceScanHost,
): BuiltInMarketplaceScan {
  function isMarketplaceEvidence(value: unknown): value is MarketplaceManifest {
    return isPluginCopyManifest(value);
  }

  async function readClaudeMarketplaceManifest(
    file: string,
  ): Promise<MarketplaceManifest | null> {
    return host.readManifestJson(file, isMarketplaceEvidence);
  }

  async function readCodexMarketplaceManifest(
    file: string,
  ): Promise<CodexMarketplaceManifest | null> {
    const accepts = (value: unknown): value is CodexMarketplaceManifest =>
      isPluginCopyEvidenceRecord(value) && Array.isArray(value.plugins);
    return host.readManifestJson(file, accepts);
  }

  function readCodexLocalPluginFacet(args: {
    marketplaceRoot: string;
    marketplacePath: string;
    pluginEntry: CodexMarketplaceManifestPluginEntry;
  }): PluginProviderFacet | null {
    const { marketplaceRoot, marketplacePath, pluginEntry } = args;
    if (!pluginEntry) return null;
    const sourcePath =
      typeof pluginEntry.source === 'string'
        ? pluginEntry.source
        : pluginEntry.source?.source === 'local'
          ? pluginEntry.source.path
          : undefined;
    if (
      typeof pluginEntry.name !== 'string' ||
      !pluginEntry.name ||
      typeof sourcePath !== 'string' ||
      !sourcePath
    ) {
      return null;
    }
    const pluginRoot = path.resolve(marketplaceRoot, sourcePath);
    if (!isPathInside(marketplaceRoot, pluginRoot)) {
      return null;
    }
    const manifest = host.readJsonSync<
      PluginManifest & Record<string, unknown>
    >(path.join(pluginRoot, '.codex-plugin', 'plugin.json'));
    if (!manifest) {
      return null;
    }
    const details = scanPluginDetails(pluginRoot, manifest, {
      manifestKind: 'codex',
    });
    return {
      provider: 'codex',
      mode: 'native',
      name:
        typeof manifest.name === 'string' ? manifest.name : pluginEntry.name,
      displayName:
        typeof manifest.interface === 'object' &&
        manifest.interface !== null &&
        'displayName' in manifest.interface &&
        typeof manifest.interface.displayName === 'string'
          ? manifest.interface.displayName
          : undefined,
      description:
        (typeof manifest.description === 'string'
          ? manifest.description
          : '') || '',
      version:
        (typeof manifest.version === 'string' ? manifest.version : '') || '',
      author: manifestAuthor(manifest.author) ?? '',
      category: manifestText(pluginEntry.category) ?? '',
      homepage:
        (typeof manifest.homepage === 'string' ? manifest.homepage : '') || '',
      installLocation: pluginRoot,
      sourcePath: pluginRoot,
      marketplacePath,
      details,
    };
  }

  function scanBundledCodexMarketplace(
    manifest: CodexMarketplaceManifest | null = host.readJsonSync<CodexMarketplaceManifest>(
      host.bundledCodexManifestPath(),
    ),
  ): {
    facets: PluginProviderFacet[];
    status: MarketplaceProviderStatus;
    name?: string;
  } {
    const manifestPath = host.bundledCodexManifestPath();
    if (!manifest || !Array.isArray(manifest.plugins)) {
      return {
        facets: [],
        status: providerStatus('codex', {
          accepted: false,
          marketplaceName: host.builtInMarketplaceName(),
          marketplacePath: manifestPath,
          installLocation: host.bundledPluginsDir(),
          error: host.pathExists(manifestPath)
            ? 'No Codex plugins were detected.'
            : undefined,
        }),
      };
    }

    const facets = manifest.plugins
      .map((pluginEntry) =>
        readCodexLocalPluginFacet({
          marketplaceRoot: host.bundledPluginsDir(),
          marketplacePath: manifestPath,
          pluginEntry,
        }),
      )
      .filter((facet): facet is PluginProviderFacet => facet !== null);

    return {
      facets,
      name:
        manifestText(manifest.interface?.displayName) ??
        manifestText(manifest.name),
      status: providerStatus('codex', {
        accepted: true,
        pluginCount: facets.length,
        marketplaceName:
          manifestText(manifest.name) ?? host.builtInMarketplaceName(),
        marketplacePath: manifestPath,
        installLocation: host.bundledPluginsDir(),
        error:
          facets.length === 0 ? 'No Codex plugins were detected.' : undefined,
      }),
    };
  }

  function readClaudeBuiltInPluginInstallStatus(
    pluginName: string,
    version?: string,
    marketplaceName: string = host.builtInMarketplaceName(),
  ): BuiltInProviderInstallStatus {
    const key = `${pluginName}@${marketplaceName}`;
    try {
      const installedPluginsPath = host.claudeInstalledPluginsPath();
      const installedPlugins = host.readJsonSync<unknown>(installedPluginsPath);
      if (installedPlugins === null && host.pathExists(installedPluginsPath)) {
        // The file is there but could not be read or parsed: the install state
        // is unknown, which is not the same as "not installed".
        return {
          available: true,
          installed: false,
          version,
          error: `Could not read ${installedPluginsPath}.`,
        };
      }
      // Parse the file with the helpers and user-scope rule chats use when they
      // inherit Claude plugins without a project.
      const entry = claudeInstalledPluginsMap(installedPlugins)?.[key];
      const entries = Array.isArray(entry) ? entry : entry ? [entry] : [];
      for (const candidate of entries) {
        // Installs here are user-scoped; a project or local install belongs to
        // one repository and does not make the plugin available everywhere.
        if (!isRecord(candidate) || !isUserScopedInstall(candidate)) {
          continue;
        }
        const installPath = installPathOf(candidate);
        if (installPath === undefined || !isPluginInstallRoot(installPath)) {
          continue;
        }
        const settingsPath = host.claudeSettingsPath();
        const settings = host.readJsonSync<{
          enabledPlugins?: Record<string, boolean>;
        }>(settingsPath);
        if (settings === null && host.pathExists(settingsPath)) {
          // The settings file is there but could not be read or parsed, so
          // whether the user turned the plugin off is unknown: a failed read,
          // not "on".
          return {
            available: true,
            installed: true,
            version,
            installPath,
            error: `Could not read ${settingsPath}.`,
          };
        }
        return {
          available: true,
          installed: true,
          enabled: settings?.enabledPlugins?.[key] !== false,
          version,
          installPath,
        };
      }
    } catch (error) {
      return {
        available: true,
        installed: false,
        version,
        error: errorMessage(error),
      };
    }
    return { available: true, installed: false, version };
  }

  /** The on-disk root of a marketplace Canopy manages, by its provider name. */
  function managedMarketplaceRootForName(
    marketplaceName: string,
  ): string | undefined {
    if (marketplaceName === host.builtInMarketplaceName())
      return path.resolve(host.bundledPluginsDir());
    const curatedDir = host.curatedMarketplaceDir();
    if (curatedDir && marketplaceName === host.curatedMarketplaceName())
      return path.resolve(curatedDir);
    return undefined;
  }

  /**
   * Why Codex could not load the managed marketplace `marketplaceName`, when
   * `plugin/list` reports a load error under its root; `undefined` when it
   * loaded, or when the failures belong to other marketplaces.
   */
  function managedMarketplaceLoadError(
    list: CodexPluginList,
    marketplaceName: string,
  ): string | undefined {
    const root = managedMarketplaceRootForName(marketplaceName);
    if (root === undefined) return undefined;
    return list.marketplaceLoadErrors.find((failure) =>
      isPathInside(root, failure.marketplacePath),
    )?.message;
  }

  async function readCodexBuiltInPluginInstallStatus(
    pluginName: string,
    version?: string,
    pluginListResult?: CodexPluginListResult,
    marketplaceName: string = host.builtInMarketplaceName(),
  ): Promise<BuiltInProviderInstallStatus> {
    try {
      const listResult =
        pluginListResult ??
        ({
          success: true,
          data: await host.listCodexPlugins(),
        } satisfies CodexPluginListResult);
      if (!listResult.success) {
        return {
          available: true,
          installed: false,
          version,
          error: listResult.error,
        };
      }
      const list = listResult.data;
      if (marketplaceName === host.curatedMarketplaceName()) {
        const error = managedMarketplaceLoadError(list, marketplaceName);
        if (error) return { available: true, installed: false, version, error };
      }
      const marketplace = list.marketplaces.find(
        (entry) => entry.name === marketplaceName,
      );
      if (marketplace === undefined) {
        // A marketplace Codex failed to load is missing from the list, which
        // would read as "not installed" for every plugin in it.
        const loadError = managedMarketplaceLoadError(list, marketplaceName);
        if (loadError !== undefined) {
          return {
            available: true,
            installed: false,
            version,
            error: loadError,
          };
        }
      }
      const summary = marketplace?.plugins.find(
        (entry) => entry.name.toLowerCase() === pluginName.toLowerCase(),
      );
      // First install registers Codex. Absence without a load error is known
      // uninstalled; an existing marketplace omitting this plugin is incomplete.
      if (
        marketplaceName === host.curatedMarketplaceName() &&
        marketplace &&
        !summary
      ) {
        return {
          available: true,
          installed: false,
          version,
          error: 'Incomplete curated Codex plugin listing.',
        };
      }
      return {
        available: true,
        installed: summary?.installed === true,
        enabled:
          typeof summary?.enabled === 'boolean' ? summary.enabled : undefined,
        version: manifestText(version) ?? manifestText(summary?.localVersion),
      };
    } catch (error) {
      return {
        available: true,
        installed: false,
        version,
        error: errorMessage(error),
      };
    }
  }

  async function readBuiltInPluginInstallStatus(
    plugin: PluginInfo,
    codexPluginListResult?: CodexPluginListResult,
    marketplaceName: string = host.builtInMarketplaceName(),
  ): Promise<BuiltInPluginInstallStatus> {
    const status: BuiltInPluginInstallStatus = { checkedAt: nowIso() };
    if (plugin.facets.claude) {
      status.claude = readClaudeBuiltInPluginInstallStatus(
        plugin.facets.claude.name,
        plugin.facets.claude.version,
        marketplaceName,
      );
    } else {
      status.claude = { available: false, installed: false };
    }
    if (plugin.facets.codex) {
      status.codex = await readCodexBuiltInPluginInstallStatus(
        plugin.facets.codex.name,
        plugin.facets.codex.version,
        codexPluginListResult,
        marketplaceName,
      );
    } else {
      status.codex = { available: false, installed: false };
    }
    return status;
  }

  /**
   * Populates `globalInstallStatus` for the plugins of a locally managed
   * marketplace (built-in or curated), sharing one `host.listCodexPlugins()` call
   * across every plugin that has a Codex facet.
   */
  async function withManagedPluginInstallStatus(
    plugins: PluginInfo[],
    marketplaceName: string,
  ): Promise<PluginInfo[]> {
    const codexPluginListResult: CodexPluginListResult | undefined =
      plugins.some((plugin) => plugin.facets.codex)
        ? await host
            .listCodexPlugins()
            .then((data) => ({ success: true as const, data }))
            .catch((error) => ({
              success: false as const,
              error: errorMessage(error),
            }))
        : undefined;
    const pluginsWithStatus: PluginInfo[] = [];
    for (const plugin of plugins) {
      pluginsWithStatus.push({
        ...plugin,
        globalInstallStatus: await readBuiltInPluginInstallStatus(
          plugin,
          codexPluginListResult,
          marketplaceName,
        ),
      });
    }
    if (marketplaceName === host.curatedMarketplaceName()) {
      await host.resolveCuratedActiveRoots?.(
        pluginsWithStatus,
        codexPluginListResult,
      );
    }
    return carryOverBuiltInPluginInstallErrors(pluginsWithStatus);
  }

  const BUILT_IN_INSTALL_PROVIDERS: readonly PluginProvider[] = [
    'claude',
    'codex',
  ];

  /**
   * A failed install stays on the plugin's cached status until an install into
   * that provider succeeds. A scan rebuilds every status from the provider
   * apps, which know nothing of the attempt, so the recorded failure is carried
   * over from the cache while the plugin remains uninstalled there.
   */
  async function carryOverBuiltInPluginInstallErrors(
    plugins: PluginInfo[],
  ): Promise<PluginInfo[]> {
    const cache = await host.readCatalog();
    if (cache?.version !== 2) return plugins;
    const previous = new Map<string, BuiltInPluginInstallStatus>();
    for (const marketplace of cache.marketplaces) {
      for (const plugin of marketplace.plugins) {
        if (plugin.globalInstallStatus)
          previous.set(
            `${plugin.marketplaceId}\n${plugin.name}`,
            plugin.globalInstallStatus,
          );
      }
    }
    return plugins.map((plugin) => {
      const before = previous.get(`${plugin.marketplaceId}\n${plugin.name}`);
      const status = plugin.globalInstallStatus;
      if (!before || !status) return plugin;
      let changed = false;
      const next: BuiltInPluginInstallStatus = { ...status };
      for (const provider of BUILT_IN_INSTALL_PROVIDERS) {
        const current = status[provider];
        const prior = before[provider];
        if (
          isCuratedPluginMarketplaceId(plugin.marketplaceId) &&
          current?.error &&
          prior?.installed
        ) {
          next[provider] = { ...prior, error: current.error };
          changed = true;
          continue;
        }
        const installError = before[provider]?.installError;
        if (
          installError === undefined ||
          !current ||
          current.installed ||
          current.installError !== undefined
        )
          continue;
        next[provider] = { ...current, installError };
        changed = true;
      }
      return changed ? { ...plugin, globalInstallStatus: next } : plugin;
    });
  }

  async function scanBuiltInMarketplaceUncached(
    claudeEntryIdentities?: ClaudeEntryIdentityLookup,
    knownCatalog?: AnyPluginsCache | null,
  ): Promise<MarketplaceInfo | null> {
    const claudeManifestPath = host.bundledClaudeManifestPath();
    const [claudeManifest, codexManifest] = await Promise.all([
      readClaudeMarketplaceManifest(claudeManifestPath),
      readCodexMarketplaceManifest(host.bundledCodexManifestPath()),
    ]);
    const catalog =
      knownCatalog === undefined ? await host.readCatalog() : knownCatalog;
    const identities = indexClaudeEntryIdentities([
      ...(
        claudeEntryIdentities ?? (await host.readClaudeEntryIdentities(catalog))
      ).entries,
      ...claudeManifestIdentities(
        BUILTIN_PLUGIN_MARKETPLACE_ID,
        claudeManifest,
      ),
    ]);
    const cacheIndex = await host.readCacheIndex(identities, catalog);
    const hasClaudeManifest = !!claudeManifest;
    const hasCodexManifest = !!codexManifest;
    if (!hasClaudeManifest && !hasCodexManifest) {
      return null;
    }
    const priorInstallationOwners = priorClaudeInstallationOwners(
      BUILTIN_PLUGIN_MARKETPLACE_ID,
      catalog?.version === 2 ? catalog.marketplaces : [],
      identities,
      cacheIndex,
    );
    const claudeFacets =
      claudeManifest && Array.isArray(claudeManifest.plugins)
        ? (
            await mapWithConcurrency(
              claudeManifest.plugins,
              MARKETPLACE_REFRESH_CONCURRENCY,
              (pluginEntry) =>
                readClaudePluginFacet({
                  marketplaceId: BUILTIN_PLUGIN_MARKETPLACE_ID,
                  marketplaceInstallDir: host.bundledPluginsDir(),
                  pluginEntry,
                  cacheIndex,
                  identities,
                  priorInstallationOwners,
                }),
            )
          ).filter((facet): facet is PluginProviderFacet => facet !== null)
        : [];
    const claudeStatus = providerStatus('claude', {
      accepted: hasClaudeManifest,
      pluginCount: claudeFacets.length,
      marketplaceName:
        manifestText(claudeManifest?.name) ?? host.builtInMarketplaceName(),
      marketplacePath: claudeManifestPath,
      installLocation: host.bundledPluginsDir(),
      error:
        hasClaudeManifest && claudeFacets.length === 0
          ? 'No Claude plugins were detected.'
          : undefined,
    });
    const codex = scanBundledCodexMarketplace(codexManifest);
    const plugins = mergeProviderPluginFacets({
      marketplaceId: BUILTIN_PLUGIN_MARKETPLACE_ID,
      claudePlugins: claudeFacets,
      codexPlugins: codex.facets,
    });
    const pluginsWithStatus: PluginInfo[] = (
      await withManagedPluginInstallStatus(
        plugins,
        host.builtInMarketplaceName(),
      )
    ).map((plugin) => ({ ...plugin, builtIn: true }));
    const validProviders: PluginProvider[] = [
      ...(claudeStatus.state === 'valid' ? (['claude'] as const) : []),
      ...(codex.status.state === 'valid' ? (['codex'] as const) : []),
    ];
    return {
      id: BUILTIN_PLUGIN_MARKETPLACE_ID,
      name: host.builtInMarketplaceDisplayName(),
      description: `Built-in plugins bundled with ${host.brandDisplayName()}.`,
      sourceType: 'builtin',
      sourceUrl: BUILTIN_PLUGIN_MARKETPLACE_SOURCE_URL,
      installLocation: host.bundledPluginsDir(),
      lastUpdated: nowIso(),
      builtIn: true,
      removable: false,
      pluginCount: pluginsWithStatus.length,
      plugins: pluginsWithStatus,
      providerStatus: {
        claude: claudeStatus,
        codex: codex.status,
      },
      validProviders,
    };
  }

  return {
    readClaudeMarketplaceManifest,
    readCodexMarketplaceManifest,
    readCodexLocalPluginFacet,
    readClaudeBuiltInPluginInstallStatus,
    readCodexBuiltInPluginInstallStatus,
    withManagedPluginInstallStatus,
    scanBuiltInMarketplaceUncached,
  };
}
