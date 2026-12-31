import { SHARED_PLUGIN_PIN_UNAVAILABLE, type SharedImportPort } from './port';
import {
  getShareablePluginRefKey,
  type ShareablePluginRef,
} from '@canopy/execution-engine/plugin-refs';
import type {
  MarketplaceInfo,
  PluginInfo,
  PluginProvider,
  PluginsCache,
} from '@canopy/execution-engine/types/plugins';
import type { InstalledSkillInfo } from '../../types/skills';
import type { PinnedShareablePluginRef } from '@canopy/protocol';
import {
  equivalentShareablePluginRefKeys,
  pluginShareableRefKeys,
  sharedPluginMatches,
} from '@canopy/execution-engine/plugin-refs';
import { entryIdForSelection } from '../capability-entry-id';
import {
  codexRefMarketplaces,
  pluginNeedsInstall,
} from '@canopy/protocol/plugins';
import {
  importSharedMarketplacePlugin,
  recordSharedHostedPlugin,
} from './shared-plugin-marketplace-import';

export type SharedPluginInstallTarget =
  | { entity: 'skill'; sourceId: string; skillName: string }
  | {
      entity: 'plugin';
      marketplaceId: string;
      pluginName: string;
      entryId: string;
    };

function pluginInstallTarget(
  marketplaceId: string,
  pluginName: string,
  marketplaces: readonly Pick<MarketplaceInfo, 'id' | 'curated'>[] = [],
): SharedPluginInstallTarget {
  return {
    entity: 'plugin',
    marketplaceId,
    pluginName,
    entryId: entryIdForSelection(
      { kind: 'plugin', marketplaceId, pluginName },
      marketplaces,
    ),
  };
}

function installedSkillRef(
  skill: InstalledSkillInfo,
): ShareablePluginRef | null {
  if (!skill.shareableSource || skill.name.trim().length === 0) return null;
  return {
    type: 'skill',
    source: skill.shareableSource,
    skill_name: skill.name.trim(),
  };
}

async function findInstalledSkill(
  port: SharedImportPort,
  ref: Extract<ShareablePluginRef, { type: 'skill' }>,
): Promise<SharedPluginInstallTarget | null> {
  const result = await port.skills.loadSkills();
  if (!result.success || !result.data) return null;
  const targetKey = getShareablePluginRefKey(ref);
  const found = result.data.find((skill) => {
    const candidate = installedSkillRef(skill);
    return candidate
      ? getShareablePluginRefKey(candidate) === targetKey
      : false;
  });
  return found
    ? { entity: 'skill', sourceId: found.sourceId, skillName: found.name }
    : null;
}

interface CatalogPluginMatch {
  marketplace: MarketplaceInfo;
  plugin: PluginInfo;
}

function findPluginInCache(
  ref: Exclude<ShareablePluginRef, { type: 'skill' }>,
  cache: PluginsCache,
): CatalogPluginMatch | null {
  // As listed, or by an installed plugin's own name, as an older link named
  // it (CAN-10001).
  const rows = cache.marketplaces.flatMap((marketplace) =>
    marketplace.plugins.map((plugin) => ({ marketplace, plugin })),
  );
  const [found] = sharedPluginMatches(
    equivalentShareablePluginRefKeys(ref),
    rows,
    ({ marketplace, plugin }) => pluginShareableRefKeys(plugin, marketplace),
  );
  return found ?? null;
}

function applicableBuiltInProviders(
  ref: Extract<ShareablePluginRef, { type: 'plugin' | 'claude_plugin' }>,
  plugin: PluginInfo,
): PluginProvider[] {
  const requested: PluginProvider[] =
    ref.type === 'claude_plugin' ? ['claude'] : ['claude', 'codex'];
  return requested.filter(
    (provider) => plugin.globalInstallStatus?.[provider]?.available === true,
  );
}

function findInstalledPluginInCache(
  ref: Exclude<ShareablePluginRef, { type: 'skill' }>,
  cache: PluginsCache,
): SharedPluginInstallTarget | null {
  const found = findPluginInCache(ref, cache);
  if (!found) return null;
  const builtInRef =
    ref.type !== 'codex_plugin' && ref.marketplace.type === 'builtin';
  const builtInProviders = builtInRef
    ? applicableBuiltInProviders(ref, found.plugin)
    : [];
  const installed = builtInRef
    ? builtInProviders.length > 0 &&
      builtInProviders.every(
        (provider) =>
          found.plugin.globalInstallStatus?.[provider]?.installed === true,
      )
    : !pluginNeedsInstall(found.plugin);
  return installed
    ? pluginInstallTarget(
        found.marketplace.id,
        found.plugin.name,
        cache.marketplaces,
      )
    : null;
}

async function loadPluginCache(
  port: SharedImportPort,
  cacheOnly = false,
): Promise<PluginsCache | null> {
  const result = cacheOnly
    ? await port.plugins.loadMarketplacesCacheOnly()
    : await port.plugins.loadMarketplaces();
  return result.success && result.data ? result.data : null;
}

export async function findInstalledSharedPluginTarget(
  port: SharedImportPort,
  ref: ShareablePluginRef,
): Promise<SharedPluginInstallTarget | null> {
  if (ref.type === 'skill') return findInstalledSkill(port, ref);
  const cache = await loadPluginCache(port, true);
  return cache ? findInstalledPluginInCache(ref, cache) : null;
}

function findCodexPlugin(
  ref: Extract<ShareablePluginRef, { type: 'codex_plugin' }>,
  marketplaces: MarketplaceInfo[],
): { marketplace: MarketplaceInfo; plugin: PluginInfo } | null {
  for (const marketplace of codexRefMarketplaces(
    ref.marketplace.id,
    marketplaces,
  )) {
    const plugin = marketplace.plugins.find(
      (entry) =>
        entry.name.trim().toLowerCase() ===
        ref.plugin_name.trim().toLowerCase(),
    );
    if (plugin) return { marketplace, plugin };
  }
  return null;
}

/** Whether installing a shared ref ran an install or found it in place. */
export type SharedPluginInstallOutcome = 'installed' | 'already-available';

/**
 * Install a pinned portable plugin ref without accepting source URLs from the
 * share. GitHub refs register only their normalized owner/repo marketplace;
 * provider commands resolve the actual source from the local catalog.
 */
export async function installSharedPluginRef(
  port: SharedImportPort,
  ref: ShareablePluginRef,
): Promise<SharedPluginInstallTarget> {
  return (await installSharedPluginRefWithOutcome(port, ref)).target;
}

/**
 * {@link installSharedPluginRef}, also saying whether anything was installed
 * so the install review can say when nothing ran (CAN-5017).
 */
export async function installSharedPluginRefWithOutcome(
  port: SharedImportPort,
  ref: PinnedShareablePluginRef,
): Promise<{
  target: SharedPluginInstallTarget;
  outcome: SharedPluginInstallOutcome;
}> {
  if (ref.type === 'skill') {
    const existing = await findInstalledSkill(port, ref);
    if (existing) return { target: existing, outcome: 'already-available' };
  } else {
    const cache = await loadPluginCache(port, true);
    const found = cache ? findPluginInCache(ref, cache) : null;
    const existing = cache ? findInstalledPluginInCache(ref, cache) : null;
    // CAN-10044: a pinned plugin fetched from its own source goes on to
    // main, which keeps the person's own copy and otherwise downloads the pin.
    const pinned =
      ref.type !== 'codex_plugin' &&
      ref.revision !== undefined &&
      found?.plugin.externalSource !== undefined;
    if (found && existing && !pinned) {
      // A plugin its marketplace hosts is recorded even when it is in place
      // (CAN-10027).
      if (ref.type !== 'codex_plugin')
        await recordSharedHostedPlugin(
          port,
          ref,
          found.marketplace.id,
          found.plugin,
        );
      return { target: existing, outcome: 'already-available' };
    }
  }

  if (ref.type === 'skill') {
    if (ref.source.type !== 'github') {
      throw new Error('This built-in skill is not available in this version.');
    }
    const result = await port.skills.installSkills(ref.source.repo, [
      ref.skill_name,
    ]);
    if (!result.success) {
      throw Object.assign(
        new Error(result.error ?? 'Failed to install the shared skill.'),
        { appError: result.appError },
      );
    }
    const installed = await findInstalledSkill(port, ref);
    if (!installed) {
      throw new Error('The shared skill was not found after installation.');
    }
    return { target: installed, outcome: 'installed' };
  }

  if (ref.type === 'codex_plugin') {
    const cache = await loadPluginCache(port);
    const found = cache ? findCodexPlugin(ref, cache.marketplaces) : null;
    if (!found) {
      throw new Error('This Codex plugin is not available in this version.');
    }
    // Read before installing: afterwards the plugin no longer needs it.
    const needsInstall = pluginNeedsInstall(found.plugin);
    if (needsInstall) {
      const source = found.plugin.externalSource;
      const sourceUrl =
        typeof source === 'string' ? source : (source?.url ?? '');
      if (!sourceUrl) {
        throw new Error('This Codex plugin cannot be installed automatically.');
      }
      const installed = await port.plugins.installSharedPlugin(
        ref,
        found.marketplace.id,
        found.plugin.name,
        sourceUrl,
      );
      if (
        !installed.success ||
        !installed.data ||
        pluginNeedsInstall(installed.data)
      ) {
        throw Object.assign(
          new Error(
            installed.error ?? 'The shared Codex plugin was not installed.',
          ),
          { appError: installed.appError },
        );
      }
    }
    return {
      target: pluginInstallTarget(
        found.marketplace.id,
        found.plugin.name,
        cache?.marketplaces,
      ),
      outcome: needsInstall ? 'installed' : 'already-available',
    };
  }

  if (ref.marketplace.type === 'builtin') {
    // A built-in plugin has no commit to pin: invalid, never dropped.
    if (ref.revision !== undefined)
      throw new Error(SHARED_PLUGIN_PIN_UNAVAILABLE);
    const cache = await loadPluginCache(port);
    const found = cache ? findPluginInCache(ref, cache) : null;
    if (!cache || !found) {
      throw new Error('This built-in plugin is not available in this version.');
    }
    const applicable = applicableBuiltInProviders(ref, found.plugin);
    if (applicable.length === 0) {
      throw new Error(
        'This built-in plugin has no available provider install.',
      );
    }
    const missing = applicable.filter(
      (provider) =>
        found.plugin.globalInstallStatus?.[provider]?.installed !== true,
    );
    if (missing.length > 0) {
      const installed = await port.plugins.installBuiltInPlugin({
        marketplaceId: found.marketplace.id,
        pluginName: found.plugin.name,
        providers: missing,
      });
      if (
        !installed.success ||
        !installed.data ||
        missing.some(
          (provider) =>
            installed.data?.plugin.globalInstallStatus?.[provider]
              ?.installed !== true,
        )
      ) {
        throw Object.assign(
          new Error(
            installed.error ?? 'The shared built-in plugin was not installed.',
          ),
          { appError: installed.appError },
        );
      }
    }
    return {
      target: pluginInstallTarget(
        found.marketplace.id,
        found.plugin.name,
        cache.marketplaces,
      ),
      outcome: missing.length > 0 ? 'installed' : 'already-available',
    };
  }

  // CAN-10044: a commit the share pins goes to the install with it.
  const imported = await importSharedMarketplacePlugin(
    port,
    ref.marketplace,
    ref.plugin_name,
    ref.revision === undefined ? {} : { revision: ref.revision },
  );
  const cache =
    (await loadPluginCache(port, true)) ?? (await loadPluginCache(port, false));
  return {
    target: pluginInstallTarget(
      imported.marketplaceId,
      imported.pluginName,
      cache?.marketplaces,
    ),
    outcome: imported.installed ? 'installed' : 'already-available',
  };
}
