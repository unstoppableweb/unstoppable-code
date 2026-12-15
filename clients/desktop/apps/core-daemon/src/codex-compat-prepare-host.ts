import { lstat, readdir, readFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime';
import type { PluginCacheStore } from '@canopy/core-runtime/node/catalog/plugin-cache-store';
import { isLegacyCodexChatPluginMarketplace } from '@canopy/core-runtime/node/catalog/plugin-cache-sources';
import { toPortablePluginRow } from '@canopy/core-runtime/node/catalog/plugin-read-handlers';
import type { CoreCatalogPluginWriteHost } from '@canopy/core-runtime/node/catalog/plugin-write-host';
import { isManagedPluginMarketplaceId } from '@canopy/core-runtime/node/catalog/plugin-write-security';
import { readPluginCatalogUnobservedAsync } from '@canopy/execution-engine/node/plugins/catalog-read-health';
import {
  buildCodexQualifiedReferenceMap,
  ensureCodexCompatibleClaudePlugin,
  readClaudePluginCompatibilitySource,
} from '@canopy/execution-engine/node/plugins/codex-plugin-compat';
import { observePluginCopyReferences } from '@canopy/execution-engine/node/plugins/plugin-copy-references';
import { scanPluginDetails } from '@canopy/execution-engine/node/plugins/plugin-scanner';
import {
  type CatalogPluginCodexCompatResult,
  CatalogPluginCodexCompatResultSchema,
  CORE_CATALOG_PLUGIN_WRITE_CODES,
  WORKER_CATALOG_CACHE_CODES,
} from '@canopy/protocol/canopy-core';

/**
 * CAN-9911 P1 (Ruling 08:13 Q5): the daemon builds in process with sync fs,
 * so a plugin source over this bound, or one it cannot measure in time, is
 * declined and main builds it in its materialization worker instead.
 */
export const DAEMON_CODEX_COMPAT_BUILD_BOUND = {
  maxFiles: 2_000,
  maxBytes: 32 * 1024 * 1024,
  maxScanMs: 2_000,
  /** The manifest is parsed in process; its declared paths are walked again. */
  maxManifestBytes: 256 * 1024,
  maxManifestPaths: 64,
} as const;

/** Manifest keys whose string or string[] paths the projection walks again. */
const DECLARED_PATH_KEYS = [
  'skills',
  'commands',
  'agents',
  'hooks',
  'mcpServers',
] as const;

function declaredPaths(manifest: unknown): string[] {
  if (typeof manifest !== 'object' || manifest === null) return [];
  const paths: string[] = [];
  for (const key of DECLARED_PATH_KEYS) {
    const value: unknown = Reflect.get(manifest, key);
    for (const entry of Array.isArray(value) ? value : [value])
      if (typeof entry === 'string') paths.push(entry);
  }
  return paths;
}

/**
 * The synchronous build's work within the bound: the files it reads (links
 * skipped, as it skips them), and again every file under each path its
 * manifest declares, walked once per listed entry (duplicates included), as
 * the projection reads and parses each configured root separately. All walks
 * share one byte budget. Every awaited step is inside the deadline, the last
 * one included.
 */
async function withinBuildBound(root: string): Promise<boolean> {
  const { maxFiles, maxBytes, maxScanMs, maxManifestBytes, maxManifestPaths } =
    DAEMON_CODEX_COMPAT_BUILD_BOUND;
  const deadline = Date.now() + maxScanMs;
  let bytes = 0;
  /** Files under `start` within `budget`, or undefined past it or the deadline. */
  const walk = async (
    start: string,
    budget: number,
  ): Promise<number | undefined> => {
    let files = 0;
    const pending = [start];
    for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
      const stat = await lstat(path).catch(() => undefined);
      if (Date.now() > deadline) return undefined;
      if (stat?.isDirectory())
        for (const entry of await readdir(path))
          pending.push(join(path, entry));
      else if (stat?.isFile()) {
        files += 1;
        bytes += stat.size;
        if (files > budget || bytes > maxBytes) return undefined;
      }
    }
    return Date.now() > deadline ? undefined : files;
  };
  try {
    if ((await lstat(root)).isSymbolicLink()) return false;
    if ((await walk(root, maxFiles)) === undefined) return false;
    const manifestPath = join(root, '.claude-plugin', 'plugin.json');
    const manifestStat = await lstat(manifestPath).catch(() => undefined);
    if (!manifestStat?.isFile()) return Date.now() <= deadline;
    if (manifestStat.size > maxManifestBytes) return false;
    let manifest: unknown;
    try {
      manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    } catch {
      // The projection reads an unparsable manifest as none.
    }
    const declared = declaredPaths(manifest);
    if (declared.length > maxManifestPaths) return false;
    // The declared walks share a second file budget, so the ceiling is about
    // 2x maxFiles in all (the source walk, then the declared re-walks); bytes
    // share the one maxBytes budget across every walk.
    let left = maxFiles;
    for (const entry of declared) {
      const path = resolve(root, entry);
      const inside = relative(root, path);
      if (inside.startsWith('..') || isAbsolute(inside)) continue;
      const files = await walk(path, left);
      if (files === undefined) return false;
      left -= files;
    }
    return Date.now() <= deadline;
  } catch {
    return false;
  }
}

/**
 * CAN-9911 P1: `core.catalog.plugin.codexCompat.prepare` on the daemon, the
 * writer of `plugins_cache`. It builds the plugin's MCP compatibility copy
 * into the immutable key dir P0 publishes (`ensureCodexCompatibleClaudePlugin`
 * never replaces a published key, so main's worker may build beside it) and
 * commits the `codexCompatibility` facet main's in-process prepare would,
 * through this daemon's catalog store. The copies it reads are leased first.
 * Declined before the catalog changes, so main runs it in process: a catalog
 * that is not valid or was recovered, a managed or legacy marketplace, a
 * source over the build bound, a reply the wire cannot carry, or another
 * writer publishing meanwhile. Each decline is that request's alone
 * (hostDeclined, CAN-9911 P2): main runs it in process but never marks the
 * session hostless, so a later prepare whose reply is lost is not rerun in
 * main. A key dir built before a decline is harmless: main's build of the
 * same key keeps it.
 */
export function createDaemonCodexCompatPrepareHost(options: {
  readonly dataRoot: string;
  readonly store: Pick<PluginCacheStore, 'token' | 'publish'>;
}): CoreCatalogPluginWriteHost['prepareCodexCompatibility'] {
  const managedRoot = join(options.dataRoot, 'plugin-cache');
  const declined = (): CanopyOperationError =>
    new CanopyOperationError({
      kind: 'capability_unavailable',
      code: CORE_CATALOG_PLUGIN_WRITE_CODES.hostDeclined,
      message: 'Codex compatibility is prepared by the desktop app.',
      retry: { kind: 'never' },
    });
  /** The reply main would send, or undefined when the wire cannot carry it. */
  const reply = (row: unknown): CatalogPluginCodexCompatResult | undefined => {
    const parsed = CatalogPluginCodexCompatResultSchema.safeParse({
      success: true,
      data: toPortablePluginRow(row),
    });
    return parsed.success ? parsed.data : undefined;
  };
  return async ({ marketplaceId, pluginName }) => {
    const expected = await options.store.token();
    const read = await readPluginCatalogUnobservedAsync(
      join(options.dataRoot, 'plugins-cache.json'),
    );
    if (
      read.state !== 'valid' ||
      read.recovered !== undefined ||
      isManagedPluginMarketplaceId(marketplaceId)
    ) {
      throw declined();
    }
    const lower = pluginName.toLowerCase();
    const marketplace = read.data.marketplaces.find(
      (entry) => entry.id === marketplaceId,
    );
    if (marketplace && isLegacyCodexChatPluginMarketplace(marketplace))
      throw declined();
    const plugin = marketplace?.plugins.find(
      (entry) => entry.name.toLowerCase() === lower,
    );
    if (!marketplace || !plugin)
      return { success: false, error: 'Plugin not found.' };
    if (plugin.facets.codex || plugin.facets.codexCompatibility) {
      const prepared = reply(plugin);
      if (!prepared) throw declined();
      return prepared;
    }
    const claude = plugin.facets.claude;
    if (!claude) {
      return {
        success: false,
        error: 'Codex compatibility requires a Claude plugin facet.',
      };
    }
    const pluginPath = claude.cachePath ?? claude.installLocation;
    // Leased before the read, so no sweep retires the copy under the build.
    observePluginCopyReferences([pluginPath], managedRoot);
    if (!(await withinBuildBound(pluginPath))) throw declined();
    let facet;
    try {
      const source = readClaudePluginCompatibilitySource({
        pluginName: claude.name,
        pluginPath,
        marketplaceId,
        category: claude.category ?? plugin.category ?? '',
      });
      const built = ensureCodexCompatibleClaudePlugin(
        source,
        buildCodexQualifiedReferenceMap([source]),
        {
          cacheRoot: join(managedRoot, 'codex-compatibility'),
          includeMcpServers: true,
        },
      );
      observePluginCopyReferences([built.cacheDir], managedRoot);
      facet = {
        provider: 'codex' as const,
        mode: 'compat' as const,
        name: built.pluginName,
        description: claude.description,
        version: claude.version,
        author: claude.author,
        category: built.category || claude.category,
        homepage: claude.homepage,
        installLocation: built.cacheDir,
        sourcePath: '',
        marketplacePath: claude.marketplacePath,
        cachePath: built.cacheDir,
        cachedAt: new Date().toISOString(),
        details: scanPluginDetails(built.cacheDir, { manifestKind: 'codex' }),
      };
    } catch (error) {
      // Main's prepare answers a failed build the same way.
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    const updated = {
      ...plugin,
      providerSupport: { ...plugin.providerSupport, codex: 'compat' as const },
      facets: { ...plugin.facets, codexCompatibility: facet },
    };
    const answer = reply(updated);
    if (!answer) throw declined();
    const catalog = {
      ...read.data,
      lastRefreshed: new Date().toISOString(),
      marketplaces: read.data.marketplaces.map((entry) =>
        entry.id === marketplaceId
          ? {
              ...entry,
              plugins: entry.plugins.map((row) =>
                row === plugin ? updated : row,
              ),
            }
          : entry,
      ),
    };
    let committed: unknown;
    try {
      ({ committedCatalog: committed } = await options.store.publish({
        form: 'host',
        catalog,
        expected,
        advanceProviderStamp: false,
        allowLegacy: false,
      }));
    } catch (error) {
      if (
        error instanceof CanopyOperationError &&
        error.payload.code === WORKER_CATALOG_CACHE_CODES.stale
      ) {
        throw declined();
      }
      throw error;
    }
    const stored = (committed as typeof catalog | undefined)?.marketplaces
      .find((entry) => entry.id === marketplaceId)
      ?.plugins.find((entry) => entry.name.toLowerCase() === lower);
    return (stored && reply(stored)) ?? answer;
  };
}
