import { marketplaceRefreshState } from '../lib/daemon-marketplace-progress';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  CatalogHostRefusedError,
  type CatalogPluginTarget,
  type CoreCatalogHost,
} from '@canopy/core-runtime/node/catalog';
import { pluginEntryId } from '@canopy/protocol/canopy-core';
import { parseGitHubRepo } from '@canopy/desktop-shared/lib/github-repo';
import type { IPCResult } from '@canopy/execution-engine/types/pipeline';
import type {
  MarketplaceInfo,
  PluginInfo,
} from '@canopy/execution-engine/types/plugins';
import { CanopyCloudClientError } from '../canopy-cloud/client';
import type * as CloudMarketplaces from '../canopy-cloud/plugin-marketplaces';
import { UnsafeExternalPluginUrlError } from '../plugins/external-plugin-url';
import type * as PluginHandlers from '../plugins/plugin-handlers';
import type * as PluginService from '../plugins/plugin-service';
import type {
  DaemonPluginWriteRoute,
  InProcessFallback,
} from '../lib/daemon-plugin-write-route';
import type * as PluginCatalogService from '../services/plugin-catalog-service';
import { offerCatalogRemoteControlResult } from './catalog-remote-control-results';

/** What the mutation host calls; tests inject fakes. Defaults load lazily. */
export interface DesktopCatalogMutationDeps {
  service: Pick<
    typeof PluginService,
    | 'loadMarketplacesCacheOnly'
    | 'removeMarketplace'
    | 'codexPinnedRemoveRefusal'
    | 'scheduleSelectionRefsPruneForMarketplace'
    | 'refreshMarketplaces'
    | 'updateMarketplace'
  >;
  handlers: Pick<typeof PluginHandlers, 'refreshAfterSuccess'>;
  portal: Pick<
    typeof PluginCatalogService,
    | 'addRemoteControlMarketplace'
    | 'installRemoteControlBuiltInPluginWithOutcomes'
    | 'installRemoteControlExternalPlugin'
  >;
  runSerialized: <T>(operation: () => Promise<T>) => Promise<T>;
  /** The source ledger stays here. Its marketplace effects go to the daemon first. */
  route: Pick<
    DaemonPluginWriteRoute,
    'addMarketplace' | 'refreshMarketplaces' | 'updateMarketplace'
  >;
  /** CAN-9911 S4: source.delete's removal goes to the daemon first. */
  removeRoute: Pick<DaemonPluginWriteRoute, 'removeMarketplace'>;
  refreshInventory: (reason: string) => void;
  cloud: Pick<
    typeof CloudMarketplaces,
    | 'addCloudPluginMarketplace'
    | 'confirmCloudPluginMarketplace'
    | 'resolveCloudMarketplaceCredentials'
  >;
}

const defaultDeps: DesktopCatalogMutationDeps = {
  service: {
    loadMarketplacesCacheOnly: async () =>
      (await import('../plugins/plugin-service')).loadMarketplacesCacheOnly(),
    removeMarketplace: async (marketplaceId, options) =>
      (await import('../plugins/plugin-service')).removeMarketplace(
        marketplaceId,
        options,
      ),
    codexPinnedRemoveRefusal: async (id, providers) =>
      (await import('../plugins/plugin-service')).codexPinnedRemoveRefusal(
        id,
        providers,
      ),
    scheduleSelectionRefsPruneForMarketplace: (id, fanOutRequestId) => {
      void import('../plugins/plugin-service').then((module) =>
        module.scheduleSelectionRefsPruneForMarketplace(id, fanOutRequestId),
      );
    },
    refreshMarketplaces: async (progress, options) =>
      (await import('../plugins/plugin-service')).refreshMarketplaces(
        progress,
        options,
      ),
    updateMarketplace: async (marketplaceId) =>
      (await import('../plugins/plugin-service')).updateMarketplace(
        marketplaceId,
      ),
  },
  handlers: {
    refreshAfterSuccess: async (reason, operation) =>
      (await import('../plugins/plugin-handlers')).refreshAfterSuccess(
        reason,
        operation,
      ),
  },
  portal: {
    addRemoteControlMarketplace: async (repo) =>
      (
        await import('../services/plugin-catalog-service')
      ).addRemoteControlMarketplace(repo),
    installRemoteControlBuiltInPluginWithOutcomes: async (
      marketplaceId,
      pluginName,
      providers,
    ) =>
      (
        await import('../services/plugin-catalog-service')
      ).installRemoteControlBuiltInPluginWithOutcomes(
        marketplaceId,
        pluginName,
        providers,
      ),
    installRemoteControlExternalPlugin: async (marketplaceId, pluginName) =>
      (
        await import('../services/plugin-catalog-service')
      ).installRemoteControlExternalPlugin(marketplaceId, pluginName),
  },
  cloud: {
    addCloudPluginMarketplace: async (source, context) =>
      (
        await import('../canopy-cloud/plugin-marketplaces')
      ).addCloudPluginMarketplace(source, context),
    confirmCloudPluginMarketplace: async (
      marketplaceId,
      expectedRevision,
      context,
    ) =>
      (
        await import('../canopy-cloud/plugin-marketplaces')
      ).confirmCloudPluginMarketplace(marketplaceId, expectedRevision, context),
    resolveCloudMarketplaceCredentials: async () =>
      (
        await import('../canopy-cloud/plugin-marketplaces')
      ).resolveCloudMarketplaceCredentials(),
  },
  route: {
    refreshMarketplaces: async (input, inProcess) =>
      (
        await import('../lib/daemon-plugin-write-route')
      ).daemonPluginWriteRoute.refreshMarketplaces(input, inProcess),
    updateMarketplace: async (input, inProcess) =>
      (
        await import('../lib/daemon-plugin-write-route')
      ).daemonPluginWriteRoute.updateMarketplace(input, inProcess),
    addMarketplace: async (input, inProcess) =>
      (
        await import('../lib/daemon-plugin-write-route')
      ).daemonPluginWriteRoute.addMarketplace(input, inProcess),
  },
  removeRoute: {
    removeMarketplace: async (input, inProcess) =>
      (
        await import('../lib/daemon-plugin-write-route')
      ).daemonPluginWriteRoute.removeMarketplace(input, inProcess),
  },
  refreshInventory: (reason) => {
    void import('../plugins/invocable-inventory-service').then((module) =>
      module.refreshInvocableInventoryAfterMutation(reason),
    );
  },
  runSerialized: async (operation) =>
    (
      await import('../plugins/plugin-mutation-queue')
    ).runSerializedPluginMutation(operation),
};

const runningRefreshes = new Map<string, string>();

/** Source ids with a running refresh, by operation id (read by listSources). */
export function runningCatalogRefresh(sourceId: string): string | null {
  return (
    runningRefreshes.get(sourceId) ?? marketplaceRefreshState().operationId
  );
}

let refreshGeneration = 0;

/** Whether a refresh runs, and a count that moves when one starts or ends (CAN-9057). */
export function catalogRefreshState(): {
  running: boolean;
  generation: number;
} {
  const daemon = marketplaceRefreshState();
  return {
    running: runningRefreshes.size > 0 || daemon.running,
    generation: refreshGeneration + daemon.generation,
  };
}

const MARKETPLACE_NOT_FOUND = /^Marketplace ".*" not found\.$/;
const UNINSTALL_PENDING =
  'Finish uninstalling this plugin before adding it again.';

function codedError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

/** The route's lost reply: the add may have run; resend the same key. */
function mayHaveCompleted(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('payload' in error))
    return false;
  const { payload } = error as {
    payload?: { retry?: { kind?: unknown } };
  };
  return payload?.retry?.kind === 'same_idempotency_key';
}

function codeOf(error: unknown): string | undefined {
  return typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : undefined;
}

interface RefreshSorting {
  refreshed: string[];
  failed: string[];
}

interface RefreshRow {
  id: string;
  validProviders?: unknown;
}

const hasValidProvider = ({ validProviders }: RefreshRow): boolean =>
  Array.isArray(validProviders) && validProviders.length > 0;

function installTarget(
  marketplace: MarketplaceInfo,
  plugin: PluginInfo,
): CatalogPluginTarget['install'] {
  if (marketplace.builtIn === true || marketplace.curated === true)
    return 'managed';
  return (plugin.externalSource?.url ??
    plugin.facets.claude?.externalSource?.url)
    ? 'external'
    : 'none';
}

/** The catalog host with the marketplace and install effects (CAN-4123 PR4) over the Portal mutation functions. */
export function createDesktopCatalogMutationHost(
  base: CoreCatalogHost,
  overrides: Partial<DesktopCatalogMutationDeps> = {},
): CoreCatalogHost {
  const deps: DesktopCatalogMutationDeps = { ...defaultDeps, ...overrides };

  const settle = <T>(
    operation: () => Promise<IPCResult<T>>,
  ): Promise<IPCResult<T>> =>
    deps.runSerialized(() =>
      deps.handlers.refreshAfterSuccess(
        'core.catalog.source.refresh',
        operation,
      ),
    );
  // Each leg's key derives from the refresh operation. A lost reply resends
  // it once; main runs a leg only after a decline that preceded any effect.
  const routed = <T>(
    send: (
      inProcess: (fallback?: InProcessFallback) => Promise<IPCResult<T>>,
    ) => Promise<{ result: IPCResult<T> }>,
    inProcess: () => Promise<IPCResult<T>>,
  ): Promise<IPCResult<T>> =>
    settle(async () => {
      const sent = await send(inProcess).catch((error: unknown) => {
        if (!mayHaveCompleted(error)) throw error;
        return send(async (f) => {
          if (f?.daemonDeclined) return inProcess();
          throw error;
        });
      });
      return sent.result;
    });
  const refresh = (
    providerUpdates: 'always' | 'if-stale',
    idempotencyKey: string,
  ): Promise<IPCResult<{ marketplaces: RefreshRow[] }>> =>
    routed<{ marketplaces: RefreshRow[] }>(
      (fallback) =>
        deps.route.refreshMarketplaces(
          { providerUpdates, idempotencyKey },
          fallback,
        ),
      () => deps.service.refreshMarketplaces(undefined, { providerUpdates }),
    );
  const sort = (
    ids: readonly string[],
    result: IPCResult<{ marketplaces: RefreshRow[] }>,
    into: RefreshSorting,
  ): void => {
    const rows = result.success ? (result.data?.marketplaces ?? []) : [];
    for (const id of ids) {
      const row = rows.find((marketplace) => marketplace.id === id);
      (row && hasValidProvider(row) ? into.refreshed : into.failed).push(id);
    }
  };

  const findCachedPlugin = async (
    entryId: string,
  ): Promise<CatalogPluginTarget | null> => {
    const cache = await deps.service.loadMarketplacesCacheOnly();
    if (!cache.success || !cache.data) return null;
    for (const marketplace of cache.data.marketplaces) {
      const prefix = pluginEntryId({
        marketplaceId: marketplace.id,
        pluginName: '',
      });
      if (!entryId.startsWith(prefix)) continue;
      // Today's Portal lookup: an exact name, else one case-insensitive match.
      const name = entryId.slice(prefix.length);
      const exact = marketplace.plugins.filter(
        (plugin) => plugin.name === name,
      );
      const matches =
        exact.length > 0
          ? exact
          : marketplace.plugins.filter(
              (plugin) => plugin.name.toLowerCase() === name.toLowerCase(),
            );
      const plugin = matches.length === 1 ? matches[0] : undefined;
      if (plugin)
        return {
          entryId: pluginEntryId({
            marketplaceId: marketplace.id,
            pluginName: plugin.name,
          }),
          marketplaceId: marketplace.id,
          pluginName: plugin.name,
          install: installTarget(marketplace, plugin),
        };
    }
    return null;
  };

  const isUnlistedCachedRow = async (sourceId: string): Promise<boolean> => {
    const cache = await deps.service.loadMarketplacesCacheOnly();
    const row = cache.success
      ? cache.data?.marketplaces.find(
          (marketplace) => marketplace.id === sourceId,
        )
      : undefined;
    return row !== undefined && row.builtIn !== true && row.curated !== true;
  };

  return {
    snapshot: () => base.snapshot(),
    readSelection: (scope) => base.readSelection(scope),
    replaceGlobalSelection: (expectedRevision, refs) =>
      base.replaceGlobalSelection(expectedRevision, refs),
    replaceWorkspaceSelection: (request) =>
      base.replaceWorkspaceSelection(request),
    listSources: () => base.listSources(),
    addGitSource: async (repository, options) => {
      if (parseGitHubRepo(repository) === null)
        throw new CatalogHostRefusedError('source-invalid');
      let sourceId: string;
      try {
        // The upsert's key goes to the daemon's add; an unknown outcome is
        // resent once under it, which joins or replays the daemon's add.
        // Once the daemon may have run it, main runs it only after the
        // daemon says it has no host for the add (`hostUnattached`); any
        // other fallback, an admission refusal included, stays unknown, retryable under the same key (the upsert's
        // receipt stays open, and its retry comes back with `reconcile`).
        const key = options?.idempotencyKey;
        const input = {
          repo: repository,
          ...(key !== undefined && { idempotencyKey: key }),
        };
        const noFallback = (): Promise<never> =>
          Promise.reject(
            new CanopyOperationError({
              kind: 'unavailable',
              message:
                'The source may have been added. Retry with the same key to finish it.',
              details: { idempotencyKey: key ?? null },
              retry: { kind: 'same_idempotency_key' },
            }),
          );
        const inProcess = (): ReturnType<
          typeof deps.portal.addRemoteControlMarketplace
        > => deps.portal.addRemoteControlMarketplace(repository);
        const afterUnknown = (
          fallback?: InProcessFallback,
        ): ReturnType<typeof inProcess> =>
          fallback?.daemonDeclined === true ? inProcess() : noFallback();
        const outcome = await deps.route
          .addMarketplace(
            input,
            options?.reconcile === true ? afterUnknown : inProcess,
          )
          .catch((error: unknown) => {
            if (key === undefined || !mayHaveCompleted(error)) throw error;
            return deps.route.addMarketplace(input, afterUnknown);
          });
        if (outcome.routed) {
          const served = outcome.result.success && outcome.result.data;
          if (!served)
            throw new CatalogHostRefusedError('source-provider-rejected');
          deps.refreshInventory('core.catalog.source.upsert');
          sourceId = served.marketplace.id;
        } else {
          offerCatalogRemoteControlResult(outcome.result);
          sourceId = outcome.result.marketplace.id;
        }
      } catch (error) {
        if (error instanceof CatalogHostRefusedError) throw error;
        const code = codeOf(error);
        if (code === 'invalid_payload')
          throw new CatalogHostRefusedError('source-invalid', error);
        if (code === 'execution_failed')
          throw new CatalogHostRefusedError('source-provider-rejected', error);
        throw error;
      }
      const added = (await base.listSources()).find(
        (source) => source.sourceId === sourceId,
      );
      if (!added) throw new Error('The added source is not in the catalog.');
      return added;
    },
    deleteSource: ({ sourceId, providers, guard }) =>
      deps.runSerialized(async () => {
        const current =
          (await base.listSources()).find(
            (source) => source.sourceId === sourceId,
          ) ?? null;
        const verdict = guard(current);
        // A cached marketplace source.list leaves out (D15) is still removed by
        // id, with no revision to check.
        if (verdict === 'absent' && !(await isUnlistedCachedRow(sourceId)))
          throw new CatalogHostRefusedError('source-not-found');
        if (verdict === 'builtin')
          throw new CatalogHostRefusedError('source-builtin');
        if (verdict === 'conflict')
          throw new CatalogHostRefusedError('source-conflict');
        // CAN-9911 S4: the daemon removes it; the pin check and the prune
        // stay main's. A lost reply may have removed it: refresh, no fallback.
        const pinned = await deps.service.codexPinnedRemoveRefusal(sourceId, [
          ...providers,
        ]);
        const inProcess = (): ReturnType<
          typeof deps.service.removeMarketplace
        > =>
          deps.handlers.refreshAfterSuccess('core.catalog.source.delete', () =>
            deps.service.removeMarketplace(sourceId, {
              providers: [...providers],
            }),
          );
        let removal: Awaited<ReturnType<typeof inProcess>> = {
          success: false,
          error: pinned,
        };
        if (pinned === undefined) {
          const outcome = await deps.removeRoute
            .removeMarketplace(
              { id: sourceId, providers: [...providers] },
              inProcess,
            )
            .catch((error: unknown) => {
              if (!mayHaveCompleted(error)) throw error;
              throw new CanopyOperationError({
                kind: 'unavailable',
                message:
                  'The source may have been removed. Refresh the sources to check.',
                retry: {
                  kind: 'after_refresh',
                  resource: 'core.catalog.source',
                },
              });
            });
          if (outcome.routed && outcome.result.success) {
            deps.refreshInventory('core.catalog.source.delete');
            if (outcome.result.data?.marketplace === null)
              deps.service.scheduleSelectionRefsPruneForMarketplace(
                sourceId,
                undefined,
              );
          }
          // The wire result carries main's removal fields.
          removal = outcome.result as typeof removal;
        }
        if (!removal.success || !removal.data) {
          const message = removal.success
            ? 'The marketplace could not be removed.'
            : (removal.error ?? 'The marketplace could not be removed.');
          if (MARKETPLACE_NOT_FOUND.test(message))
            throw new CatalogHostRefusedError('source-not-found');
          throw new CatalogHostRefusedError(
            'source-provider-failed',
            codedError('execution_failed', message),
          );
        }
        const outcomes = removal.data.providerOutcomes;
        const errors = providers
          .map((provider) => {
            const { error, removed, alreadyAbsent } = outcomes[provider];
            // Fail closed: a provider that did not confirm is a refusal.
            if (error || !(removed || alreadyAbsent))
              return `${provider}: ${error || 'The removal was not confirmed.'}`;
            return null;
          })
          .filter((entry): entry is string => entry !== null);
        if (errors.length > 0)
          throw new CatalogHostRefusedError(
            'source-provider-failed',
            codedError('execution_failed', errors.join('; ')),
          );
        const alreadyAbsent = providers.every(
          (provider) => outcomes[provider].alreadyAbsent,
        );
        offerCatalogRemoteControlResult({
          removed: true,
          ...(alreadyAbsent ? { alreadyAbsent: true } : {}),
        });
        return {
          removedProviders: removal.data.removedProviders,
          alreadyAbsent,
        };
      }),
    refreshSources: async (plan) => {
      const ids = [...plan.updateSourceIds, ...plan.scanOnlySourceIds];
      refreshGeneration += 1;
      for (const id of ids) runningRefreshes.set(id, plan.operationId);
      const outcome: RefreshSorting = { refreshed: [], failed: [] };
      try {
        if (plan.all && plan.mode === 'update_then_scan') {
          const result = await refresh('always', `${plan.operationId}:always`);
          sort(ids, result, outcome);
        } else {
          for (const id of plan.updateSourceIds) {
            const refreshed = await deps.runSerialized(async () => {
              // A delete queued since the plan was made must not be undone by
              // updating the source again.
              const listed = (await base.listSources()).some(
                (source) => source.sourceId === id,
              );
              if (!listed) return false;
              const result = await routed<RefreshRow>(
                (fallback) =>
                  deps.route.updateMarketplace(
                    { id, idempotencyKey: `${plan.operationId}:update:${id}` },
                    fallback,
                  ),
                () => deps.service.updateMarketplace(id),
              );
              return (
                result.success &&
                result.data !== undefined &&
                hasValidProvider(result.data)
              );
            });
            (refreshed ? outcome.refreshed : outcome.failed).push(id);
          }
          if (plan.scanOnlySourceIds.length > 0) {
            const result = await refresh(
              'if-stale',
              `${plan.operationId}:if-stale`,
            );
            sort(plan.scanOnlySourceIds, result, outcome);
          }
        }
      } finally {
        refreshGeneration += 1;
        for (const id of ids)
          if (runningRefreshes.get(id) === plan.operationId)
            runningRefreshes.delete(id);
      }
      return outcome;
    },
    // A plugin already in the cache is found at once, so identical installs
    // still reach the Portal install's in-flight collapse together; one that is
    // missing is read again behind queued marketplace changes that may add it.
    findPlugin: async (entryId) =>
      (await findCachedPlugin(entryId)) ??
      deps.runSerialized(() => findCachedPlugin(entryId)),
    publishPlugin: async (target, options) => {
      const cache = await deps.service.loadMarketplacesCacheOnly();
      const marketplace = cache.success
        ? cache.data?.marketplaces.find(
            (candidate) => candidate.id === target.marketplaceId,
          )
        : undefined;
      if (marketplace === undefined)
        throw new CatalogHostRefusedError('plugin-not-found');
      // Only a public GitHub marketplace is a source the cloud can fetch.
      const repository =
        marketplace.builtIn !== true &&
        marketplace.curated !== true &&
        marketplace.sourceType === 'github'
          ? parseGitHubRepo(marketplace.sourceUrl)
          : null;
      if (repository === null)
        throw new CatalogHostRefusedError('publish-source-unsupported');
      const refusal = (error: unknown): CatalogHostRefusedError =>
        new CatalogHostRefusedError(
          error instanceof CanopyCloudClientError && error.status === 409
            ? 'publish-revision-moved'
            : error instanceof CanopyCloudClientError && error.status === 400
              ? 'publish-source-unsupported'
              : 'publish-remote-unavailable',
          error,
        );
      let added: Awaited<
        ReturnType<
          DesktopCatalogMutationDeps['cloud']['addCloudPluginMarketplace']
        >
      >;
      let context: Awaited<
        ReturnType<
          DesktopCatalogMutationDeps['cloud']['resolveCloudMarketplaceCredentials']
        >
      >;
      try {
        // One context for both requests, checked against the account the
        // person chose, so a switch mid-publish can't send it elsewhere.
        context = await deps.cloud.resolveCloudMarketplaceCredentials();
      } catch (error) {
        throw refusal(error);
      }
      if (
        options?.expectedAccountId !== undefined &&
        context.account?.id !== options.expectedAccountId
      )
        throw new CatalogHostRefusedError('publish-account-mismatch');
      try {
        added = await deps.cloud.addCloudPluginMarketplace(repository, context);
      } catch (error) {
        throw refusal(error);
      }
      let sync = added.sync;
      if (sync.status === 'preview') {
        try {
          sync = await deps.cloud.confirmCloudPluginMarketplace(
            added.marketplaceId,
            sync.revision,
            context,
          );
        } catch (error) {
          throw refusal(error);
        }
      }
      if (sync.status !== 'applied')
        throw new CatalogHostRefusedError('publish-revision-moved');
      const pluginKey =
        sync.pluginKeys.find((key) => key === target.pluginName) ??
        sync.pluginKeys.find(
          (key) => key.toLowerCase() === target.pluginName.toLowerCase(),
        );
      if (pluginKey === undefined)
        throw new CatalogHostRefusedError('plugin-not-found');
      return {
        publicationId: added.marketplaceId,
        remoteEntryId: pluginEntryId({
          marketplaceId: `marketplace:${added.marketplaceId}`,
          pluginName: pluginKey,
        }),
        revision: sync.revision,
      };
    },
    publishPluginPackage: async (target, pkg, options) => {
      const cache = await deps.service.loadMarketplacesCacheOnly();
      const marketplace = cache.success
        ? cache.data?.marketplaces.find(
            (candidate) => candidate.id === target.marketplaceId,
          )
        : undefined;
      if (marketplace === undefined)
        throw new CatalogHostRefusedError('plugin-not-found');
      // A built-in or curated plugin is already in the cloud catalog.
      if (marketplace.builtIn === true || marketplace.curated === true)
        throw new CatalogHostRefusedError('publish-source-unsupported');
      return (
        await import('../plugins/publish-plugin-to-cloud')
      ).publishPluginPackageToCloud(
        target,
        pkg,
        { id: marketplace.id, label: marketplace.name },
        undefined,
        options,
      );
    },
    publishSkill: async (entryId, pkg, options) =>
      (await import('../skills/publish-skill-to-cloud')).publishSkillToCloud(
        entryId,
        pkg,
        undefined,
        options,
      ),
    unpublishSkill: async (publicationId, expectedRemoteVersion) =>
      (
        await import('../skills/publish-skill-to-cloud')
      ).unpublishSkillFromCloud(publicationId, expectedRemoteVersion),
    installPlugin: async (target, providers) => {
      let outcome: PluginCatalogService.RemoteControlPluginInstallOutcome;
      try {
        outcome =
          target.install === 'external'
            ? {
                result: await deps.portal.installRemoteControlExternalPlugin(
                  target.marketplaceId,
                  target.pluginName,
                ),
                installedProviders: ['claude'],
                failedProviders: [],
              }
            : await deps.portal.installRemoteControlBuiltInPluginWithOutcomes(
                target.marketplaceId,
                target.pluginName,
                [...providers],
              );
      } catch (error) {
        const code = codeOf(error);
        if (
          error instanceof UnsafeExternalPluginUrlError ||
          (target.install === 'external' && code === 'invalid_payload')
        )
          throw new CatalogHostRefusedError('plugin-source-rejected', error);
        if (
          code === 'execution_failed' &&
          error instanceof Error &&
          error.message === UNINSTALL_PENDING
        )
          throw new CatalogHostRefusedError('plugin-uninstall-pending', error);
        throw new CatalogHostRefusedError('plugin-install-failed', error);
      }
      offerCatalogRemoteControlResult(outcome.result);
      return {
        installed: outcome.installedProviders,
        failed: outcome.failedProviders,
      };
    },
  };
}
