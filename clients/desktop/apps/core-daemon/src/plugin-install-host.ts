import {
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import {
  createCodexInstallHost,
  type CodexInstallHost,
} from './codex-install-host';
import type { PluginMutationQueue } from './plugin-mutation';
import type { ProviderLaunchPort } from '@canopy/core-runtime/node/catalog/provider-launch';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { readClaudeEntryIdentities } from '@canopy/core-runtime/node/catalog/plugin-copy-retirement';
import { BUILTIN_PLUGIN_MARKETPLACE_ID } from '@canopy/core-runtime/node/catalog/plugin-write-security';
import type { MarketplaceMutationLock } from '@canopy/core-runtime/node/catalog/marketplace-service';
import type { PluginCacheStore } from '@canopy/core-runtime/node/catalog/plugin-cache-store';
import {
  hasPluginSkills,
  type PluginPayloadPort,
} from '@canopy/core-runtime/node/catalog/plugin-install-copy';
import type { CoreCatalogHost } from '@canopy/core-runtime/node/catalog/host';
import { createPluginInstallService } from '@canopy/core-runtime/node/catalog/plugin-install-service';
import type { CoreCatalogPluginWriteHost } from '@canopy/core-runtime/node/catalog/plugin-write-host';
import {
  STRICT_REMOTE_CONFIG,
  stripUrlCredentialsForRemote,
  type PluginDnsLookup,
} from '@canopy/core-runtime/node/catalog/plugin-write-security';
import type { InstalledItemRef } from '@canopy/protocol/installed-items';
import { CORE_CATALOG_PLUGIN_WRITE_CODES } from '@canopy/protocol/canopy-core';
import {
  sharedMarketplaceGuardArgs,
  readPluginCacheIndexAsync,
  readPluginCatalogUnobservedAsync,
} from '@canopy/execution-engine/node/plugins/catalog-read-health';
import {
  manifestAuthor,
  manifestText,
} from '@canopy/execution-engine/node/plugins/marketplace-facets';
import {
  matchPluginSources,
  stripPluginSourceCredentials,
} from '@canopy/execution-engine/node/plugins/plugin-copy';
import { sweepPluginCache } from '@canopy/execution-engine/node/plugins/plugin-copy-sweep';
import { scanPluginDetails } from '@canopy/execution-engine/node/plugins/plugin-scanner';
import { marketplacePluginKeys } from '@canopy/execution-engine/plugin-refs';
import {
  builtInMarketplaceBrandNames,
  createBuiltInMarketplaceScan,
  type CodexPluginList,
} from '@canopy/execution-engine/node/plugins/builtin-marketplace-scan';
import {
  credentialsRequired,
  isCredentialRefusal,
} from './marketplace-host-declines';
import { marketplaceRemovalPorts } from './marketplace-remove-host';

const PLUGIN_GIT_TIMEOUT_MS = 15 * 60 * 1000;

export type DaemonPluginGit = (
  args: readonly string[],
  options: { readonly timeoutMs: number; readonly skipLfsSmudge?: boolean },
) => Promise<{ code: number | null; stdout: string; stderr: string }>;

export interface DaemonPluginBuiltIn {
  readonly bundledPluginsDir: string;
  claude(
    args: readonly string[],
  ): Promise<{ code: number | null; stdout: string; stderr: string }>;
  listCodexPlugins(): Promise<CodexPluginList>;
}

const declined = (
  code: 'hostUnattached' | 'hostDeclined',
): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'capability_unavailable',
    code: CORE_CATALOG_PLUGIN_WRITE_CODES[code],
    message: 'This plugin is installed by the desktop app.',
    retry: { kind: 'never' },
  });

const skillsToMain = (error: unknown): never => {
  const skills =
    error instanceof CanopyOperationError &&
    error.payload.kind === 'capability_unavailable' &&
    error.payload.code === undefined;
  throw skills ? declined('hostDeclined') : error;
};

const inside = (root: string, path: string): boolean => {
  const rel = relative(root, path);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`);
};

export function createDaemonPluginInstallHost(options: {
  readonly dataRoot: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly store: PluginCacheStore;
  readonly lock: MarketplaceMutationLock;
  readonly git: DaemonPluginGit;
  readonly afterInstall?: () => Promise<void>;
  readonly builtIn?: DaemonPluginBuiltIn;
  pendingUninstalls(): Promise<readonly { target: InstalledItemRef }[]>;
  refresh(): Promise<unknown>;
  readonly dnsLookup?: PluginDnsLookup;
}): Pick<
  CoreCatalogPluginWriteHost,
  | 'installExternalPlugin'
  | 'installBuiltInPlugin'
  | 'readStoredPluginSource'
  | 'credentialFreeGitUrl'
  | 'scrubRemoteErrorText'
> &
  Pick<CoreCatalogHost, 'findPlugin' | 'installPlugin'> & {
    readonly canInstallBuiltInPlugin: (request: {
      readonly marketplaceId: string;
      readonly pluginName: string;
      readonly providers: readonly ('claude' | 'codex')[];
    }) => Promise<boolean>;
  } {
  const cacheRoot = join(options.dataRoot, 'plugin-cache');
  const compatRoot = join(cacheRoot, 'codex-compatibility');
  const run = async (
    args: readonly string[],
    strict = false,
  ): Promise<string> => {
    const out = await options.git(args, {
      timeoutMs: PLUGIN_GIT_TIMEOUT_MS,
      skipLfsSmudge: strict,
    });
    if (out.code !== 0)
      throw new Error(out.stderr.trim() || `git exited with ${out.code}`);
    return out.stdout.trim();
  };
  const payload: PluginPayloadPort = {
    platform: process.platform,
    isManagedCopy: (path) =>
      inside(cacheRoot, resolve(path)) &&
      !inside(compatRoot, resolve(path)) &&
      resolve(path) !== compatRoot,
    matchPluginSources,
    stripPluginSourceCredentials,
    async materialize({ directoryName, sourceUrl, revision, followRedirects }) {
      const strict = !followRedirects;
      const config = strict ? STRICT_REMOTE_CONFIG : [];
      const cachePath = join(cacheRoot, directoryName);
      const stage = `${cachePath}.stage`;
      const git = (...args: string[]): Promise<string> =>
        run(['-C', stage, ...config, ...args], strict);
      let commit: string;
      let failed = false;
      try {
        await mkdir(cacheRoot, { recursive: true });
        await run(['init', '-q', '--', stage]);
        await git('remote', 'add', '--', 'origin', sourceUrl);
        await git(
          ...['fetch', '--depth=1', '--no-tags', 'origin', '--end-of-options'],
          revision?.sha ?? revision?.ref ?? 'HEAD',
        );
        const attributes = join(stage, '.git', 'info', 'attributes');
        const kept = await readFile(attributes).catch((error: unknown) => {
          if (Reflect.get(Object(error), 'code') === 'ENOENT') return null;
          throw error;
        });
        if (strict) {
          await mkdir(dirname(attributes), { recursive: true });
          await writeFile(attributes, '* -filter\n', 'utf8');
        }
        try {
          await git('checkout', '-q', '-f', '--detach', 'FETCH_HEAD');
        } finally {
          if (strict)
            await (kept === null
              ? rm(attributes, { force: true })
              : writeFile(attributes, kept));
        }
        commit = await git('rev-parse', '--verify', 'HEAD^{commit}');
        if (
          revision?.sha &&
          commit.toLowerCase() !== revision.sha.toLowerCase()
        )
          throw new Error(
            'The fetched commit does not match the pinned commit',
          );
        const root = await realpath(stage);
        const folder = await realpath(
          join(root, ...(revision?.path ?? '').split('/').filter(Boolean)),
        );
        if (
          (folder !== root && !inside(root, folder)) ||
          inside(join(root, '.git'), folder) ||
          !(await stat(folder)).isDirectory()
        )
          throw new Error(
            "This plugin's folder was not found in its repository.",
          );
        await rename(folder, cachePath);
        if (folder !== root)
          await rename(join(root, '.git'), join(cachePath, '.git'));
      } catch (error) {
        failed = true;
        await rm(cachePath, {
          recursive: true,
          force: true,
          maxRetries: 3,
        }).catch(() => undefined);
        throw isCredentialRefusal(
          error instanceof Error ? error.message : undefined,
        )
          ? credentialsRequired()
          : error;
      } finally {
        const cleanup = rm(stage, {
          recursive: true,
          force: true,
          maxRetries: 3,
        });
        if (failed) await cleanup.catch(() => undefined);
        else await cleanup;
      }
      const read: unknown = await readFile(
        join(cachePath, '.claude-plugin', 'plugin.json'),
        'utf8',
      ).then(JSON.parse, () => null);
      const manifest =
        read && typeof read === 'object' && !Array.isArray(read)
          ? (read as Record<string, unknown>)
          : null;
      const details = scanPluginDetails(cachePath, manifest);
      if (details.skills.length)
        await rm(cachePath, { recursive: true, force: true });
      const text = (key: string): string => manifestText(manifest?.[key]) ?? '';
      return {
        cachePath,
        commit,
        details,
        manifest: manifest
          ? {
              ...{ name: text('name'), description: text('description') },
              ...{ homepage: text('homepage'), version: text('version') },
              author: manifestAuthor(manifest.author) ?? '',
            }
          : undefined,
      };
    },
  };
  const removal = marketplaceRemovalPorts(options);
  const notServed = (): never => {
    throw new Error('Not served by the background service yet.');
  };
  const { builtIn } = options;
  const claudeDir =
    options.environment.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), '.claude');
  const names = builtInMarketplaceBrandNames();
  const readJson = (file: string): unknown => {
    try {
      return JSON.parse(readFileSync(file, 'utf8')) as unknown;
    } catch {
      return null;
    }
  };
  const record = (value: unknown): Record<string, unknown> | undefined =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  let codexFailed = false;
  const scan =
    builtIn &&
    createBuiltInMarketplaceScan({
      ...names,
      bundledPluginsDir: () => builtIn.bundledPluginsDir,
      bundledClaudeManifestPath: () =>
        join(builtIn.bundledPluginsDir, '.claude-plugin', 'marketplace.json'),
      bundledCodexManifestPath: () =>
        join(
          builtIn.bundledPluginsDir,
          '.agents',
          'plugins',
          'marketplace.json',
        ),
      curatedMarketplaceName: () => undefined,
      curatedMarketplaceDir: () => undefined,
      claudeInstalledPluginsPath: () =>
        join(claudeDir, 'plugins', 'installed_plugins.json'),
      claudeSettingsPath: () => join(claudeDir, 'settings.json'),
      listCodexPlugins: () =>
        builtIn.listCodexPlugins().catch((error: unknown) => {
          codexFailed = true;
          throw error;
        }),
      readJsonSync: <T>(file: string) => readJson(file) as T | null,
      pathExists: existsSync,
      readManifestJson: <T>(
        file: string,
        accepts: (value: unknown) => value is T,
      ) =>
        readFile(file, 'utf8').then(
          (text) => {
            const value = JSON.parse(text) as unknown;
            return accepts(value) ? value : null;
          },
          () => null,
        ),
      readCatalog: async () => {
        const read = await readPluginCatalogUnobservedAsync(
          join(options.dataRoot, 'plugins-cache.json'),
        );
        return read.state === 'valid' ? read.data : null;
      },
      readClaudeEntryIdentities: (catalog) =>
        readClaudeEntryIdentities(
          removal.identities,
          catalog?.version === 2 ? catalog.marketplaces : [],
        ),
      readCacheIndex: async () => {
        const read = await readPluginCacheIndexAsync(
          join(options.dataRoot, 'plugin-cache-index.json'),
        );
        return read.state === 'absent'
          ? { version: 1, entries: {} }
          : read.data;
      },
    });
  const scanBuiltIn = async (): Promise<
    Awaited<
      ReturnType<NonNullable<typeof scan>['scanBuiltInMarketplaceUncached']>
    >
  > => {
    if (!scan) throw declined('hostUnattached');
    codexFailed = false;
    const row = await scan.scanBuiltInMarketplaceUncached();
    if (codexFailed) throw declined('hostDeclined');
    return row;
  };
  const registeredByMain = (): boolean => {
    if (!builtIn) return false;
    const root = resolve(builtIn.bundledPluginsDir);
    const name = names.builtInMarketplaceName();
    const known = record(
      readJson(join(claudeDir, 'plugins', 'known_marketplaces.json')),
    );
    const location = record(known?.[name])?.installLocation;
    if (typeof location !== 'string' || resolve(location) !== root)
      return false;
    const ledger = record(
      readJson(join(options.dataRoot, 'built-in-plugin-marketplaces.json')),
    );
    const entries = ledger?.version === 1 ? ledger.entries : undefined;
    return (
      Array.isArray(entries) &&
      entries.some((entry: unknown) => {
        const receipt = record(entry);
        return (
          receipt?.provider === 'claude' &&
          typeof receipt.marketplaceName === 'string' &&
          receipt.marketplaceName.toLowerCase() === name.toLowerCase() &&
          typeof receipt.sourceRoot === 'string' &&
          resolve(receipt.sourceRoot) === root
        );
      })
    );
  };
  const service = createPluginInstallService({
    lock: options.lock,
    store: options.store,
    readCatalog: async () => {
      const read = await readPluginCatalogUnobservedAsync(
        join(options.dataRoot, 'plugins-cache.json'),
      );
      if (read.state !== 'valid' || read.recovered)
        throw declined('hostDeclined');
      return read.data;
    },
    readIndex: () => removal.readIndex(),
    registry: removal.identities,
    scanManaged: (marketplaceId) =>
      marketplaceId === BUILTIN_PLUGIN_MARKETPLACE_ID
        ? scanBuiltIn()
        : Promise.reject(declined('hostDeclined')),
    invalidateManaged: () => undefined,
    provider: {
      supportedProviders: builtIn ? ['claude'] : [],
      install: async (_provider, target) => {
        if (!builtIn) return notServed();
        const out = await builtIn.claude([
          ...['plugin', 'install'],
          `${target.pluginName}@${names.builtInMarketplaceName()}`,
          ...['--scope', 'user'],
        ]);
        if (out.code === 0) return { installed: true };
        if (
          /already (added|exists|installed|registered)/i.test(
            `${out.stderr}\n${out.stdout}`,
          )
        )
          return { alreadyInstalled: true };
        throw declined('hostDeclined');
      },
    },
    payload,
    ownership: {
      pendingUninstalls: () => options.pendingUninstalls(),
      records: { read: () => Promise.resolve({}), update: notServed },
      noteDirectPluginAdd: () => undefined,
    },
    credentialFreeGitUrl: stripUrlCredentialsForRemote,
    ...(options.dnsLookup && { dnsLookup: options.dnsLookup }),
    scrubRemoteErrorText: (text, url) =>
      text.split(url).join(stripUrlCredentialsForRemote(url)),
    sharedPinKeys: marketplacePluginKeys,
    noteMutation: () => undefined,
    refreshAfterExternal: () => options.refresh().then(() => undefined),
  });
  const gitRuns = (): Promise<unknown> =>
    run(['--version']).catch(() => {
      throw declined('hostUnattached');
    });
  const managedHere = (
    marketplaceId: string,
    providers: readonly string[],
  ): void => {
    if (!builtIn) throw declined('hostUnattached');
    if (
      marketplaceId !== BUILTIN_PLUGIN_MARKETPLACE_ID ||
      providers.some((provider) => provider !== 'claude') ||
      !registeredByMain()
    )
      throw declined('hostDeclined');
  };
  async function installed<T>(
    work: Promise<T>,
    succeeded: (result: T) => boolean,
  ): Promise<T> {
    const result = await work;
    if (succeeded(result)) await options.afterInstall?.();
    return result;
  }
  return {
    credentialFreeGitUrl: service.credentialFreeGitUrl,
    scrubRemoteErrorText: service.scrubRemoteErrorText,
    readStoredPluginSource: service.readStoredPluginSource,
    canInstallBuiltInPlugin: async (request) => {
      try {
        managedHere(request.marketplaceId, request.providers);
        const catalogRead = await readPluginCatalogUnobservedAsync(
          join(options.dataRoot, 'plugins-cache.json'),
        );
        if (catalogRead.state !== 'valid' || catalogRead.recovered) {
          return false;
        }
        const market = await scanBuiltIn();
        if (!market || market.id !== request.marketplaceId) return false;
        const plugin = market.plugins.find(
          (row) => row.name.toLowerCase() === request.pluginName.toLowerCase(),
        );
        if (!plugin || hasPluginSkills(plugin)) return false;
        return true;
      } catch {
        return false;
      }
    },
    installBuiltInPlugin: async (request) => {
      managedHere(request.marketplaceId, request.providers);
      return installed(
        service.installBuiltInPlugin(request).catch(skillsToMain),
        (result) => result.success,
      );
    },
    installExternalPlugin: async (request) => {
      await gitRuns();
      return installed(
        service.installExternalPlugin(request).catch(skillsToMain),
        (result) => result.success,
      );
    },
    findPlugin: service.findPlugin,
    installPlugin: async (target, providers) => {
      if (target.install === 'external') await gitRuns();
      else managedHere(target.marketplaceId, providers);
      return installed(
        service.installPlugin(target, providers).catch(skillsToMain),
        () => true,
      );
    },
  };
}

export async function readDaemonPluginCacheIndexPreflight(
  dataRoot: string,
): Promise<{
  readonly sharedUnknown: boolean;
  readonly shared: ReadonlyMap<string, { readonly hasRevision: boolean }>;
}> {
  const indexRead = await readPluginCacheIndexAsync(
    join(dataRoot, 'plugin-cache-index.json'),
  );
  if (indexRead.state === 'absent') {
    return { sharedUnknown: false, shared: new Map() };
  }
  if (indexRead.state !== 'valid' || indexRead.recovered) {
    return { sharedUnknown: true, shared: new Map() };
  }
  const index = indexRead.data;
  if (index.sharedUnknown === true) {
    return { sharedUnknown: true, shared: new Map() };
  }
  const shared = new Map<string, { readonly hasRevision: boolean }>();
  if (index.shared) {
    for (const [key, entry] of Object.entries(index.shared)) {
      shared.set(key, { hasRevision: entry.revision !== undefined });
    }
  }
  return { sharedUnknown: false, shared };
}

export async function sweepDaemonPluginCopies(options: {
  dataRoot: string;
  environment: Readonly<Record<string, string | undefined>>;
  store: PluginCacheStore;
  listCodexPlugins(): Promise<unknown>;
}): Promise<void> {
  const { dataRoot, environment, store } = options;
  const plugins = join(
    environment.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), '.claude'),
    'plugins',
  );
  const expected = await store.token();
  await sweepPluginCache({
    dataRoot,
    managedRoot: join(dataRoot, 'plugin-cache'),
    claude: {
      installedPlugins: join(plugins, 'installed_plugins.json'),
      knownMarketplaces: join(plugins, 'known_marketplaces.json'),
    },
    provider: { listCodexPlugins: () => options.listCodexPlugins() },
    removeCopy: (candidate) =>
      rm(candidate, { recursive: true, force: true, maxRetries: 3 }),
    publish: async (index) => {
      await store.publishPair({ form: 'host', expected, index });
    },
  });
}

export function createDaemonCodexPluginInstallHost(options: {
  readonly queue: PluginMutationQueue;
  readonly launcher: ProviderLaunchPort;
  readonly dataRoot: string;
  readonly os: PlatformOperatingSystem;
  readonly environment: Readonly<Record<string, string | undefined>>;
}): CodexInstallHost {
  return createCodexInstallHost({
    ...options,
    sharedMarketplaceGuardArgs: () =>
      sharedMarketplaceGuardArgs({
        environment: options.environment,
        os: options.os,
        dataDir: undefined,
      }),
  });
}
