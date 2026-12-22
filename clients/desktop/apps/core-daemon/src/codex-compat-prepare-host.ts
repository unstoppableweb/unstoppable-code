import { lstat, readdir, readFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime';
import type { PluginCacheStore } from '@canopy/core-runtime/node/catalog/plugin-cache-store';
import { isLegacyCodexChatPluginMarketplace } from '@canopy/core-runtime/node/catalog/plugin-cache-sources';
import { toPortablePluginRow } from '@canopy/core-runtime/node/catalog/plugin-read-handlers';
import type { CoreCatalogPluginWriteHost } from '@canopy/core-runtime/node/catalog/plugin-write-host';
import { readPluginCatalogUnobservedAsync } from '@canopy/execution-engine/node/plugins/catalog-read-health';
import { observePluginCopyReferences } from '@canopy/execution-engine/node/plugins/plugin-copy-references';
import {
  type CatalogPluginCodexCompatResult,
  CatalogPluginCodexCompatResultSchema,
  WORKER_CATALOG_CACHE_CODES,
} from '@canopy/protocol/canopy-core';
import {
  buildCodexCompatCopy,
  type CodexCompatBuilder,
  createOffThreadCodexCompatBuilder,
  embeddedCodexCompatBuildWorker,
} from './codex-compat-build';

/**
 * CAN-9911 P1 (Ruling 08:13 Q5): the daemon builds in process with sync fs
 * only within this bound. A plugin source over it, or one it cannot measure
 * in time, builds on the daemon's worker thread instead.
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

/** Publishes raced by another writer before a prepare gives up. */
export const DAEMON_CODEX_COMPAT_STALE_ATTEMPTS = 3;

type PrepareRequest = Parameters<
  CoreCatalogPluginWriteHost['prepareCodexCompatibility']
>[0];

const failure = (error: string): CatalogPluginCodexCompatResult => ({
  success: false,
  error,
});

/**
 * CAN-9911: `core.catalog.plugin.codexCompat.prepare` on the daemon, the
 * writer of `plugins_cache` and the only one that prepares (main's in-process
 * prepare is gone from the resolve path). It builds the plugin's MCP
 * compatibility copy into the immutable key dir P0 publishes
 * (`ensureCodexCompatibleClaudePlugin` never replaces a published key) and
 * commits the `codexCompatibility` facet through this daemon's catalog store,
 * with the reply main's prepare sent. The copies it reads are leased first.
 * A source within {@link DAEMON_CODEX_COMPAT_BUILD_BOUND} builds in process;
 * a larger one, or one it cannot measure in time, builds on a worker thread
 * (the compiled daemon's embedded worker; a source run builds in process).
 * Managed marketplaces build as any other, as main's prepare did. A publish
 * another writer raced is read and tried again, up to
 * {@link DAEMON_CODEX_COMPAT_STALE_ATTEMPTS} times. It never hands a prepare
 * back to main: what it cannot do is a failed prepare, with main's message
 * where main had one.
 */
export function createDaemonCodexCompatPrepareHost(options: {
  readonly dataRoot: string;
  readonly store: Pick<PluginCacheStore, 'token' | 'publish'>;
  /** Builds a source over the bound; defaults as above. */
  readonly offThreadBuild?: CodexCompatBuilder;
}): CoreCatalogPluginWriteHost['prepareCodexCompatibility'] {
  const managedRoot = join(options.dataRoot, 'plugin-cache');
  const cacheRoot = join(managedRoot, 'codex-compatibility');
  const inProcess: CodexCompatBuilder = (input) =>
    Promise.resolve().then(() => buildCodexCompatCopy(input));
  const embedded = embeddedCodexCompatBuildWorker();
  const offThread =
    options.offThreadBuild ??
    (embedded
      ? createOffThreadCodexCompatBuilder({ workerSource: embedded })
      : inProcess);
  /** The reply main would send, or undefined when the wire cannot carry it. */
  const reply = (row: unknown): CatalogPluginCodexCompatResult | undefined => {
    const parsed = CatalogPluginCodexCompatResultSchema.safeParse({
      success: true,
      data: toPortablePluginRow(row),
    });
    return parsed.success ? parsed.data : undefined;
  };
  const unreturnable = (): CatalogPluginCodexCompatResult =>
    failure('The prepared plugin could not be returned.');

  /** One read, build and publish; `stale` when another writer published first. */
  const attempt = async ({
    marketplaceId,
    pluginName,
  }: PrepareRequest): Promise<CatalogPluginCodexCompatResult | 'stale'> => {
    const expected = await options.store.token();
    const read = await readPluginCatalogUnobservedAsync(
      join(options.dataRoot, 'plugins-cache.json'),
    );
    if (read.state !== 'valid')
      return failure('Plugin cache is not initialized.');
    // A damaged catalog reads as recovered: publish nothing over it.
    if (read.recovered !== undefined)
      return failure('The plugin catalog could not be read.');
    const lower = pluginName.toLowerCase();
    const marketplace = read.data.marketplaces.find(
      (entry) => entry.id === marketplaceId,
    );
    // Main's catalog hides the legacy Codex chat marketplace.
    const plugin =
      marketplace && !isLegacyCodexChatPluginMarketplace(marketplace)
        ? marketplace.plugins.find(
            (entry) => entry.name.toLowerCase() === lower,
          )
        : undefined;
    if (!marketplace || !plugin) return failure('Plugin not found.');
    if (plugin.facets.codex || plugin.facets.codexCompatibility)
      return reply(plugin) ?? unreturnable();
    const claude = plugin.facets.claude;
    if (!claude)
      return failure('Codex compatibility requires a Claude plugin facet.');
    const pluginPath = claude.cachePath ?? claude.installLocation;
    // Leased before the read, so no sweep retires the copy under the build.
    observePluginCopyReferences([pluginPath], managedRoot);
    const build = (await withinBuildBound(pluginPath)) ? inProcess : offThread;
    let built;
    try {
      built = await build({
        pluginName: claude.name,
        pluginPath,
        marketplaceId,
        category: claude.category ?? plugin.category ?? '',
        cacheRoot,
      });
    } catch (error) {
      // Main's prepare answers a failed build the same way.
      return failure(error instanceof Error ? error.message : String(error));
    }
    observePluginCopyReferences([built.cacheDir], managedRoot);
    const facet = {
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
      details: built.details,
    };
    const updated = {
      ...plugin,
      providerSupport: { ...plugin.providerSupport, codex: 'compat' as const },
      facets: { ...plugin.facets, codexCompatibility: facet },
    };
    const answer = reply(updated);
    if (!answer) return unreturnable();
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
      )
        return 'stale';
      throw error;
    }
    const stored = (committed as typeof catalog | undefined)?.marketplaces
      .find((entry) => entry.id === marketplaceId)
      ?.plugins.find((entry) => entry.name.toLowerCase() === lower);
    return (stored && reply(stored)) ?? answer;
  };

  return async (request) => {
    for (
      let tries = 0;
      tries < DAEMON_CODEX_COMPAT_STALE_ATTEMPTS;
      tries += 1
    ) {
      const result = await attempt(request);
      if (result !== 'stale') return result;
    }
    return failure('The plugin catalog changed during preparation. Try again.');
  };
}
