import { randomUUID } from 'node:crypto';
import {
  readClaudeEntryIdentities,
  type ClaudeIdentityPort,
  type PluginCopyIndex,
} from './plugin-copy-retirement';
import { parseInstallSource, manifestSourceUrl } from './plugin-install-source';
import {
  CatalogPluginInstallBuiltInResultSchema,
  CatalogPluginInstallExternalResultSchema,
  CORE_CATALOG_PLUGIN_WRITE_CODES,
  WORKER_CATALOG_CACHE_CODES,
  pluginEntryId,
  type WorkerCatalogCacheToken,
} from '@canopy/protocol/canopy-core';
import type {
  MarketplaceInfo,
  PluginDetails,
  PluginInfo,
  PluginProvider,
  PluginProviderFacet,
} from '@canopy/protocol/plugins';
import {
  BUILT_IN_PLUGIN_MARKETPLACE_REQUIRED_MESSAGE,
  CLAUDE_FACET_UNAVAILABLE_MESSAGE,
  CODEX_FACET_UNAVAILABLE_MESSAGE,
  PLUGIN_NOT_IN_MARKETPLACE_MESSAGE,
  PLUGIN_UNINSTALL_PENDING_MESSAGE,
  REMOTE_PLUGIN_INSTALL_FAILED_MESSAGE,
  REMOTE_PLUGIN_SOURCE_MISMATCH,
} from '@canopy/protocol/plugins/remote-install';
import { CanopyOperationError } from '../../runtime/errors';
import {
  CatalogHostRefusedError,
  type CatalogPluginTarget,
  type CoreCatalogHost,
} from './host';
import {
  automaticInstallRestricted,
  hasPluginSkills,
  planInstalledCopy,
  PluginListingChanged,
  sameCheckout,
  selectPluginCopy,
  type CopySnapshot,
  type PluginPayloadPort,
} from './plugin-install-copy';
import {
  releasePluginCompanions,
  uninstallPending,
  type InstallTarget,
  type PluginOwnershipPort,
} from './plugin-install-ownership';
import type {
  CoreCatalogPluginWriteHost,
  PluginWriteOriginatingCaller,
} from './plugin-write-host';
import {
  isManagedPluginMarketplaceId,
  restrictedPluginSourceRefusal,
  remoteInstallFailureReason,
  type PluginDnsLookup,
} from './plugin-write-security';

interface Catalog {
  readonly version: 2;
  readonly marketplaces: readonly MarketplaceInfo[];
  readonly lastRefreshed: string;
  readonly lastProviderRefreshAt?: string;
}

interface Publication {
  readonly expected: WorkerCatalogCacheToken;
  readonly form: 'host';
  readonly catalog: Catalog;
}

interface ProviderOutcome {
  readonly installed: boolean;
  readonly error?: string;
}

export interface PluginInstallProviderPort {
  readonly supportedProviders: readonly PluginProvider[];
  install(
    provider: PluginProvider,
    target: InstallTarget,
  ): Promise<ProviderOutcome | { readonly alreadyInstalled: true }>;
}

export interface PluginInstallOptions {
  readonly lock: { run<T>(work: () => Promise<T>): Promise<T> };
  readonly store: {
    token(): Promise<WorkerCatalogCacheToken>;
    publish(request: Publication): Promise<unknown>;
    publishPair(
      request: Publication & { readonly index: CopySnapshot['index'] },
    ): Promise<unknown>;
  };
  readCatalog(): Promise<Catalog>;
  readIndex(catalog: Catalog): Promise<PluginCopyIndex>;
  readonly registry: Omit<ClaudeIdentityPort, 'parseSource'>;
  scanManaged(marketplaceId: string): Promise<MarketplaceInfo | null>;
  invalidateManaged(marketplaceId: string): void;
  readonly provider: PluginInstallProviderPort;
  readonly payload: PluginPayloadPort;
  readonly ownership: PluginOwnershipPort;
  credentialFreeGitUrl(url: string): string;
  scrubRemoteErrorText(text: string, url: string): string;
  readonly dnsLookup?: PluginDnsLookup;
  noteMutation(
    target: InstallTarget,
    copy?: { entryName: string; cachePath: string },
  ): void;
  sharedPinKeys?(
    marketplace: MarketplaceInfo,
    names: readonly string[],
  ): readonly string[];
  refreshAfterExternal(): Promise<void>;
}

type InstallHost = Pick<
  CoreCatalogPluginWriteHost,
  | 'installBuiltInPlugin'
  | 'installExternalPlugin'
  | 'readStoredPluginSource'
  | 'credentialFreeGitUrl'
  | 'scrubRemoteErrorText'
> &
  Pick<CoreCatalogHost, 'findPlugin' | 'installPlugin'>;

type Outcome =
  | {
      success: false;
      plugin?: PluginInfo;
      error: string;
      refusal:
        | 'plugin-source-rejected'
        | 'plugin-uninstall-pending'
        | 'plugin-install-failed'
        | 'plugin-not-installable'
        | 'plugin-not-found';
    }
  | { success: true; plugin: PluginInfo };

function reject(
  error: string,
  refusal: Extract<
    Outcome,
    { success: false }
  >['refusal'] = 'plugin-install-failed',
  plugin?: PluginInfo,
): Outcome {
  return { success: false, error, refusal, plugin };
}

function unavailable(): never {
  throw new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'This plugin requires a skill installation.',
    retry: { kind: 'never' },
  });
}

function locate(catalog: Catalog, entryId: string): CatalogPluginTarget | null {
  for (const market of catalog.marketplaces) {
    const prefix = pluginEntryId({ marketplaceId: market.id, pluginName: '' });
    if (!entryId.startsWith(prefix)) continue;
    const name = entryId.slice(prefix.length);
    const exact = market.plugins.filter((row) => row.name === name);
    const matches = exact.length
      ? exact
      : market.plugins.filter(
          (row) => row.name.toLowerCase() === name.toLowerCase(),
        );
    if (matches.length !== 1) continue;
    const row = matches[0];
    const target = { marketplaceId: market.id, pluginName: row.name };
    return {
      ...target,
      entryId: pluginEntryId(target),
      install:
        market.builtIn || market.curated
          ? 'managed'
          : (row.externalSource?.url ?? row.facets.claude?.externalSource?.url)
            ? 'external'
            : 'none',
    };
  }
  return null;
}

function stored(
  catalog: Catalog,
  target: InstallTarget,
  alias = false,
): string | undefined {
  const row = catalog.marketplaces
    .find((m) => m.id === target.marketplaceId)
    ?.plugins.find((p) => p.name === target.pluginName);
  const source: unknown = row?.externalSource;
  if (typeof source === 'string') return source || undefined;
  if (alias)
    return row?.externalSource?.url ?? row?.facets.claude?.externalSource?.url;
  return manifestSourceUrl(source) || undefined;
}

function replace(catalog: Catalog, marketplace: MarketplaceInfo): Catalog {
  return {
    ...catalog,
    marketplaces: catalog.marketplaces.some((m) => m.id === marketplace.id)
      ? catalog.marketplaces.map((m) =>
          m.id === marketplace.id ? marketplace : m,
        )
      : [...catalog.marketplaces, marketplace],
  };
}

function withoutSharedPins(
  index: PluginCopyIndex,
  keys: readonly string[],
): PluginCopyIndex {
  const shared = { ...index.shared };
  let moved = false;
  for (const key of keys) {
    const recorded = shared[key];
    if (recorded?.revision === undefined) continue;
    shared[key] =
      recorded.refused === undefined ? {} : { refused: recorded.refused };
    moved = true;
  }
  return moved ? { ...index, shared } : index;
}

function projectDetails(
  details: PluginInfo['details'],
): PluginDetails | null | undefined {
  if (!details) return details;
  const file = ({
    name,
    description,
  }: PluginDetails['agents'][number]): PluginDetails['agents'][number] => ({
    name,
    description,
    filePath: '',
  });
  return {
    skills: details.skills.map(({ name, description, userInvocable }) => ({
      name,
      description,
      userInvocable,
      path: '',
    })),
    agents: details.agents.map(file),
    commands: details.commands.map(file),
    apps: details.apps?.map(file),
    hooks: details.hooks.map(({ event, hookType, async }) => ({
      event,
      hookType,
      async,
    })),
    mods: details.mods?.map(() => ({ module: '', hooksFile: '' })),
    mcpServers: details.mcpServers.map(({ name, type }) => ({ name, type })),
    lspServers: details.lspServers.map(({ name, languages }) => ({
      name,
      languages,
      command: '',
    })),
    hasReadme: details.hasReadme,
    rootApp: details.rootApp,
    scanGaps: details.scanGaps,
  };
}

function project(row: PluginInfo, options: PluginInstallOptions): unknown {
  const safe = (url?: string): string | undefined =>
    url === undefined ? undefined : options.credentialFreeGitUrl(url);
  const facet = (
    value?: PluginProviderFacet,
  ): PluginProviderFacet | undefined =>
    value && {
      ...value,
      details: projectDetails(value.details),
      installLocation: '',
      sourcePath: '',
      marketplacePath: undefined,
      cachePath: undefined,
      externalSource: value.externalSource && {
        ...value.externalSource,
        url: safe(value.externalSource.url),
      },
    };
  const status = row.globalInstallStatus;
  const projected: unknown = JSON.parse(
    JSON.stringify({
      ...row,
      details: projectDetails(row.details),
      harnessInstalls: undefined,
      sourcePath: '',
      cachePath: undefined,
      externalSource: row.externalSource && {
        ...row.externalSource,
        url: safe(row.externalSource.url),
      },
      facets: {
        claude: facet(row.facets.claude),
        codex: facet(row.facets.codex),
        codexCompatibility: facet(row.facets.codexCompatibility),
      },
      globalInstallStatus: status && {
        ...status,
        claude: status.claude && {
          ...status.claude,
          installPath: undefined,
          error: undefined,
          installError: undefined,
        },
        codex: status.codex && {
          ...status.codex,
          installPath: undefined,
          error: undefined,
          installError: undefined,
        },
      },
    }),
  );
  return projected;
}

async function publishFresh<T>(
  options: PluginInstallOptions,
  build: (catalog: Catalog, expected: WorkerCatalogCacheToken) => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const expected = await options.store.token();
    const catalog = await options.readCatalog();
    try {
      return await build(catalog, expected);
    } catch (error) {
      if (
        attempt ||
        !(error instanceof CanopyOperationError) ||
        error.payload.code !== WORKER_CATALOG_CACHE_CODES.stale
      )
        throw error;
    }
  }
}

export function createPluginInstallService(
  options: PluginInstallOptions,
): InstallHost {
  const { ownership, provider, payload, store } = options;
  async function readCopies(catalog: Catalog): Promise<CopySnapshot> {
    const index = await options.readIndex(catalog);
    const { registry } = options;
    const identities = await readClaudeEntryIdentities(
      {
        readRegistry: () => registry.readRegistry(),
        readManifest: (id) => registry.readManifest(id),
        taintEvidence: () => registry.taintEvidence(),
        parseSource: parseInstallSource,
      },
      catalog.marketplaces,
    );
    return { index, identities };
  }

  let tail = Promise.resolve();
  function exclusive<T>(effect: () => Promise<T>): Promise<T> {
    const result = tail.then(() => options.lock.run(effect));
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async function managed(
    catalog: Catalog,
    target: InstallTarget,
    providers: readonly PluginProvider[],
  ): Promise<{
    result: Outcome;
    outcomes: Partial<Record<PluginProvider, ProviderOutcome>>;
  }> {
    const outcomes: Partial<Record<PluginProvider, ProviderOutcome>> = {};
    const run = async (): Promise<Outcome> => {
      if (!isManagedPluginMarketplaceId(target.marketplaceId))
        return reject(
          BUILT_IN_PLUGIN_MARKETPLACE_REQUIRED_MESSAGE,
          'plugin-not-installable',
        );
      if (await uninstallPending(ownership, catalog.marketplaces, target))
        return reject(
          PLUGIN_UNINSTALL_PENDING_MESSAGE,
          'plugin-uninstall-pending',
        );
      const find = (market: MarketplaceInfo | null): PluginInfo | undefined =>
        market?.id === target.marketplaceId
          ? market.plugins.find(
              (row) =>
                row.name.toLowerCase() === target.pluginName.toLowerCase(),
            )
          : undefined;
      const plugin = find(await options.scanManaged(target.marketplaceId));
      if (!plugin)
        return reject(PLUGIN_NOT_IN_MARKETPLACE_MESSAGE, 'plugin-not-found');
      if (hasPluginSkills(plugin)) unavailable();
      const duplicates: PluginProvider[] = [];
      let typedFailure: CanopyOperationError | undefined;
      try {
        for (const name of ['claude', 'codex'] as const) {
          if (!providers.includes(name)) continue;
          const facet = plugin.facets[name];
          if (!facet) {
            outcomes[name] = {
              installed: false,
              error:
                name === 'claude'
                  ? CLAUDE_FACET_UNAVAILABLE_MESSAGE
                  : CODEX_FACET_UNAVAILABLE_MESSAGE,
            };
            continue;
          }
          try {
            if (!provider.supportedProviders.includes(name)) {
              outcomes[name] = {
                installed: false,
                error: 'Plugin installation is unavailable for this provider.',
              };
              continue;
            }
            const outcome = await provider.install(name, {
              marketplaceId: target.marketplaceId,
              pluginName: facet.name,
            });
            if ('alreadyInstalled' in outcome) duplicates.push(name);
            else
              outcomes[name] = outcome.installed
                ? { installed: true }
                : {
                    installed: false,
                    error: REMOTE_PLUGIN_INSTALL_FAILED_MESSAGE,
                  };
          } catch (error) {
            if (error instanceof CanopyOperationError) typedFailure ??= error;
            outcomes[name] = {
              installed: false,
              error: REMOTE_PLUGIN_INSTALL_FAILED_MESSAGE,
            };
          }
        }
      } finally {
        options.invalidateManaged(target.marketplaceId);
        options.noteMutation(target);
      }
      if (
        typedFailure &&
        !duplicates.length &&
        !Object.values(outcomes).some((result) => result.installed)
      )
        throw typedFailure;
      let refreshed: PluginInfo | null = null;
      try {
        refreshed = await publishFresh(options, async (latest, expected) => {
          const market = await options.scanManaged(target.marketplaceId);
          const row = find(market);
          if (!market || !row) throw new PluginListingChanged();
          await store.publish({
            form: 'host',
            expected,
            catalog: {
              ...replace(latest, market),
              lastRefreshed: new Date().toISOString(),
            },
          });
          return row;
        });
      } catch (error) {
        if (!(error instanceof PluginListingChanged)) {
          if (Object.values(outcomes).some((result) => result.installed))
            await releasePluginCompanions(ownership, [target]);
          throw error;
        }
      }
      for (const name of duplicates) {
        const status = refreshed?.globalInstallStatus?.[name];
        outcomes[name] =
          status?.installed &&
          refreshed?.facets[name]?.name === plugin.facets[name]?.name
            ? { installed: true }
            : {
                installed: false,
                error: 'The provider could not verify the installed plugin.',
              };
      }
      if (!Object.values(outcomes).some((result) => result.installed)) {
        return reject(
          Object.entries(outcomes)
            .map(([name, value]) => `${name}: ${value.error ?? 'failed'}`)
            .join('; '),
          'plugin-install-failed',
          refreshed ?? plugin,
        );
      }
      await releasePluginCompanions(ownership, [target]);
      if (!refreshed)
        return reject(
          new PluginListingChanged().message,
          'plugin-install-failed',
          plugin,
        );
      return { success: true, plugin: refreshed };
    };
    return { result: await run(), outcomes };
  }

  async function external(
    catalog: Catalog,
    target: InstallTarget,
    sourceUrl: string,
    origin: PluginWriteOriginatingCaller | 'catalog',
    { companion = false, automatic = false } = {},
  ): Promise<Outcome> {
    const importing = origin !== 'catalog' && origin.kind === 'main';
    const strict =
      origin === 'catalog' ||
      origin.kind === 'remoteDevice' ||
      (importing && origin.strict);
    const market = catalog.marketplaces.find(
      (m) => m.id === target.marketplaceId,
    );
    if (!market)
      return reject(PLUGIN_NOT_IN_MARKETPLACE_MESSAGE, 'plugin-not-found');
    const listed = (from: Catalog): boolean =>
      stored(from, target, origin === 'catalog' || automatic) === sourceUrl;
    if (!sourceUrl || (strict && !listed(catalog)))
      return reject(REMOTE_PLUGIN_SOURCE_MISMATCH, 'plugin-source-rejected');
    if (await uninstallPending(ownership, catalog.marketplaces, target))
      return reject(
        PLUGIN_UNINSTALL_PENDING_MESSAGE,
        'plugin-uninstall-pending',
      );
    const select = (
      snapshot: CopySnapshot,
      m: MarketplaceInfo,
    ): ReturnType<typeof selectPluginCopy> => {
      const selection = selectPluginCopy(
        snapshot,
        m,
        target.pluginName,
        sourceUrl,
        payload,
      );
      if (importing) {
        const keys = options.sharedPinKeys?.(m, [
          target.pluginName,
          selection.name,
          selection.entryName,
        ]);
        if (
          !keys ||
          snapshot.index.sharedUnknown ||
          keys.some(
            (key) => snapshot.index.shared?.[key]?.revision !== undefined,
          )
        )
          throw new CanopyOperationError({
            kind: 'capability_unavailable',
            code: CORE_CATALOG_PLUGIN_WRITE_CODES.hostDeclined,
            message: 'This plugin is installed by the desktop app.',
            retry: { kind: 'never' },
          });
      }
      return selection;
    };
    const isRestricted = (
      snapshot: CopySnapshot,
      m: MarketplaceInfo,
      selection: ReturnType<typeof selectPluginCopy>,
    ): boolean =>
      strict ||
      (automatic &&
        automaticInstallRestricted({
          index: snapshot.index,
          marketplace: m,
          requestedName: target.pluginName,
          selection,
          sourceUrl,
          payload,
          sharedKeys: options.sharedPinKeys?.(m, [
            target.pluginName,
            selection.entryName,
          ]),
        }));
    const copies = await readCopies(catalog);
    const before = select(copies, market);
    const restricted = isRestricted(copies, market, before);
    if (restricted && !listed(catalog))
      return reject(REMOTE_PLUGIN_SOURCE_MISMATCH, 'plugin-source-rejected');
    if (before.row && hasPluginSkills(before.row)) unavailable();
    if (restricted) {
      const refusal = await restrictedPluginSourceRefusal(
        sourceUrl,
        options.dnsLookup,
      );
      if (refusal) return reject(refusal, 'plugin-source-rejected');
    }
    const copy = await payload
      .materialize({
        directoryName: `plugin-${randomUUID()}`,
        sourceUrl,
        revision: before.revision,
        followRedirects: !restricted,
        origin,
      })
      .catch((error: unknown) => {
        if (
          error instanceof CanopyOperationError &&
          error.payload.code === CORE_CATALOG_PLUGIN_WRITE_CODES.hostDeclined
        )
          throw error;
        const reason = remoteInstallFailureReason(
          error instanceof Error ? error.message : '',
        );
        return { error: reason };
      });
    if ('error' in copy) return reject(copy.error);
    if (copy.details.skills.length) unavailable();
    const cachedAt = new Date().toISOString();
    let replacedNames: readonly string[] = [];
    const installed = await publishFresh(options, async (latest, expected) => {
      const current = latest.marketplaces.find(
        (m) => m.id === target.marketplaceId,
      );
      if (!current || (restricted && !listed(latest)))
        throw new PluginListingChanged();
      const snapshot = await readCopies(latest);
      const selection = select(snapshot, current);
      if (selection.row && hasPluginSkills(selection.row)) unavailable();
      if (
        !sameCheckout(before, selection) ||
        isRestricted(snapshot, current, selection) !== restricted
      )
        throw new PluginListingChanged();
      const plan = planInstalledCopy({
        snapshot,
        selection,
        marketplace: current,
        copy,
        payload,
        sourceUrl,
        restricted,
        cachedAt,
      });
      const row = plan.marketplace.plugins.find(
        (plugin) => plugin.cachePath === copy.cachePath,
      );
      if (!row) throw new PluginListingChanged();
      try {
        await store.publishPair({
          form: 'host',
          expected,
          index: importing
            ? plan.index
            : withoutSharedPins(
                plan.index,
                options.sharedPinKeys?.(current, [
                  selection.name,
                  selection.entryName,
                ]) ?? [],
              ),
          catalog: replace(latest, plan.marketplace),
        });
      } catch (error) {
        if (
          !(error instanceof CanopyOperationError) ||
          error.payload.code !== WORKER_CATALOG_CACHE_CODES.stale
        ) {
          const landed = await options
            .readCatalog()
            .then((fresh) => options.readIndex(fresh))
            .then(
              (index) =>
                index.entries[`${market.id}/${selection.entryName}`]
                  ?.cachePath === copy.cachePath,
              () => undefined,
            );
          if (landed !== false)
            options.noteMutation(
              target,
              landed
                ? { entryName: selection.entryName, cachePath: copy.cachePath }
                : undefined,
            );
        }
        throw error;
      }
      options.noteMutation(target, {
        entryName: selection.entryName,
        cachePath: copy.cachePath,
      });
      replacedNames = [
        selection.entryName,
        ...(selection.row ? [selection.row.name] : []),
      ];
      return row;
    });
    if (!companion)
      await releasePluginCompanions(
        ownership,
        [target.pluginName, installed.name, ...replacedNames].map(
          (pluginName) => ({ marketplaceId: target.marketplaceId, pluginName }),
        ),
      );
    await options.refreshAfterExternal().catch(() => undefined);
    return { success: true, plugin: installed };
  }

  return {
    credentialFreeGitUrl: (url) => options.credentialFreeGitUrl(url),
    scrubRemoteErrorText: (text, url) =>
      options.scrubRemoteErrorText(text, url),
    readStoredPluginSource: async (marketplaceId, pluginName) =>
      stored(await options.readCatalog(), { marketplaceId, pluginName }),
    findPlugin: async (entryId) =>
      locate(await options.readCatalog(), entryId) ??
      exclusive(async () => locate(await options.readCatalog(), entryId)),
    installBuiltInPlugin: (request) =>
      exclusive(async () => {
        const { result, outcomes } = await managed(
          await options.readCatalog(),
          {
            marketplaceId: request.marketplaceId,
            pluginName: request.pluginName,
          },
          request.providers,
        );
        const { plugin } = result;
        return CatalogPluginInstallBuiltInResultSchema.parse({
          success: result.success,
          ...(!result.success ? { error: result.error } : {}),
          ...(plugin
            ? {
                data: {
                  plugin: project(plugin, options),
                  providerOutcomes: outcomes,
                },
              }
            : {}),
        });
      }),
    installExternalPlugin: (request) =>
      exclusive(async () => {
        if (
          request.remote !==
            (request.origin.kind === 'main'
              ? request.origin.strict
              : request.origin.kind === 'remoteDevice') ||
          (request.remote && request.disableRedirects !== true)
        )
          throw new CanopyOperationError({
            kind: 'permission_denied',
            code: CORE_CATALOG_PLUGIN_WRITE_CODES.originRejected,
            message:
              'The plugin change names a caller that does not match its remote flag.',
            retry: { kind: 'never' },
          });
        const result = await external(
          await options.readCatalog(),
          {
            marketplaceId: request.marketplaceId,
            pluginName: request.pluginName,
          },
          request.sourceUrl,
          request.origin,
          { companion: request.asCompanion, automatic: request.automatic },
        ).catch((error: unknown) => {
          if (error instanceof PluginListingChanged)
            return reject(error.message);
          throw error;
        });
        return CatalogPluginInstallExternalResultSchema.parse(
          result.success
            ? { success: true, data: project(result.plugin, options) }
            : { success: false, error: result.error },
        );
      }),
    installPlugin: (target, providers) =>
      exclusive(async () => {
        const catalog = await options.readCatalog();
        const current = locate(catalog, target.entryId);
        if (!current) throw new CatalogHostRefusedError('plugin-not-found');
        if (
          current.marketplaceId !== target.marketplaceId ||
          current.pluginName !== target.pluginName ||
          current.install !== target.install ||
          current.install === 'none' ||
          (current.install === 'external' &&
            (providers.length !== 1 || providers[0] !== 'claude'))
        )
          throw new CatalogHostRefusedError('plugin-not-installable');
        try {
          if (current.install === 'external') {
            const result = await external(
              catalog,
              current,
              stored(catalog, current, true) ?? '',
              'catalog',
            );
            if (!result.success)
              throw new CatalogHostRefusedError(result.refusal);
            return { installed: ['claude'], failed: [] };
          }
          const { result, outcomes } = await managed(
            catalog,
            current,
            providers,
          );
          if (!result.success)
            throw new CatalogHostRefusedError(result.refusal);
          return {
            installed: providers.filter((name) => outcomes[name]?.installed),
            failed: providers.filter((name) => !outcomes[name]?.installed),
          };
        } catch (error) {
          if (
            error instanceof CatalogHostRefusedError ||
            error instanceof CanopyOperationError
          )
            throw error;
          throw new CatalogHostRefusedError('plugin-install-failed');
        }
      }),
  };
}
