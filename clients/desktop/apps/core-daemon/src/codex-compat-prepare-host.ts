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

export const DAEMON_CODEX_COMPAT_BUILD_BOUND = {
  maxFiles: 2_000,
  maxBytes: 32 * 1024 * 1024,
  maxScanMs: 2_000,
  maxManifestBytes: 256 * 1024,
  maxManifestPaths: 64,
} as const;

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

async function withinBuildBound(root: string): Promise<boolean> {
  const { maxFiles, maxBytes, maxScanMs, maxManifestBytes, maxManifestPaths } =
    DAEMON_CODEX_COMPAT_BUILD_BOUND;
  const deadline = Date.now() + maxScanMs;
  let bytes = 0;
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
    } catch {}
    const declared = declaredPaths(manifest);
    if (declared.length > maxManifestPaths) return false;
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

export const DAEMON_CODEX_COMPAT_STALE_ATTEMPTS = 3;

type PrepareRequest = Parameters<
  CoreCatalogPluginWriteHost['prepareCodexCompatibility']
>[0];

const failure = (error: string): CatalogPluginCodexCompatResult => ({
  success: false,
  error,
});

export function createDaemonCodexCompatPrepareHost(options: {
  readonly dataRoot: string;
  readonly store: Pick<PluginCacheStore, 'token' | 'publish'>;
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
  const reply = (row: unknown): CatalogPluginCodexCompatResult | undefined => {
    const parsed = CatalogPluginCodexCompatResultSchema.safeParse({
      success: true,
      data: toPortablePluginRow(row),
    });
    return parsed.success ? parsed.data : undefined;
  };
  const unreturnable = (): CatalogPluginCodexCompatResult =>
    failure('The prepared plugin could not be returned.');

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
    if (read.recovered !== undefined)
      return failure('The plugin catalog could not be read.');
    const lower = pluginName.toLowerCase();
    const marketplace = read.data.marketplaces.find(
      (entry) => entry.id === marketplaceId,
    );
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
