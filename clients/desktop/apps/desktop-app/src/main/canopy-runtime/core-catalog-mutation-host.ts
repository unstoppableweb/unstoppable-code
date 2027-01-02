import { CanopyOperationError } from '@canopy/core-runtime';
import {
  CatalogHostRefusedError,
  type CatalogPluginTarget,
  type CoreCatalogHost,
} from '@canopy/core-runtime/node/catalog';
import { pluginEntryId } from '@canopy/protocol/canopy-core';
import { parseGitHubRepo } from '@canopy/desktop-shared/lib/github-repo';
import type {
  MarketplaceInfo,
  PluginInfo,
} from '@canopy/execution-engine/types/plugins';
import { UnsafePluginCloneUrlError } from '@canopy/core-runtime/node/catalog/plugin-write-security';
import type * as PluginHandlers from '../plugins/plugin-handlers';
import type * as PluginService from '../plugins/plugin-service';
import type {
  DaemonPluginWriteRoute,
  InProcessFallback,
} from '../lib/daemon-plugin-write-route';
import type * as PluginCatalogService from '../services/plugin-catalog-service';

export interface DesktopCatalogMutationDeps {
  service: Pick<
    typeof PluginService,
    | 'loadMarketplacesCacheOnly'
    | 'removeMarketplace'
    | 'codexPinnedRemoveRefusal'
    | 'scheduleSelectionRefsPruneForMarketplace'
  >;
  handlers: Pick<typeof PluginHandlers, 'refreshAfterSuccess'>;
  portal: Pick<
    typeof PluginCatalogService,
    | 'addRemoteControlMarketplace'
    | 'installRemoteControlBuiltInPluginWithOutcomes'
    | 'installRemoteControlExternalPlugin'
  >;
  runSerialized: <T>(operation: () => Promise<T>) => Promise<T>;
  route: Pick<DaemonPluginWriteRoute, 'addMarketplace'>;
  removeRoute: Pick<DaemonPluginWriteRoute, 'removeMarketplace'>;
  refreshInventory: (reason: string) => void;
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
  route: {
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

const MARKETPLACE_NOT_FOUND = /^Marketplace ".*" not found\.$/;
const UNINSTALL_PENDING =
  'Finish uninstalling this plugin before adding it again.';

function codedError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

function mayHaveCompleted(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('payload' in error))
    return false;
  const { payload } = error as {
    payload?: { retry?: { kind?: unknown } };
  };
  return payload?.retry?.kind === 'same_idempotency_key';
}

export function catalogWriteOutageError(outage: string): CanopyOperationError {
  const otherRoot = outage === 'data_root_mismatch';
  return new CanopyOperationError({
    kind: 'unavailable',
    message: otherRoot
      ? "The background service uses another data folder, so this change can't be made now."
      : 'The background service is unavailable. Try again.',
    details: { reason: outage },
    retry: otherRoot
      ? { kind: 'never' }
      : { kind: 'after_refresh', resource: 'core.catalog.source' },
  });
}

function failClosedOn<T>(
  failClosed: boolean | undefined,
  run: () => Promise<T>,
): (fallback?: InProcessFallback) => Promise<T> {
  return async (fallback) => {
    if (failClosed !== true || fallback?.outage === undefined) return run();
    throw catalogWriteOutageError(fallback.outage);
  };
}

function codeOf(error: unknown): string | undefined {
  return typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : undefined;
}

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

export function createDesktopCatalogMutationHost(
  base: CoreCatalogHost,
  overrides: Partial<DesktopCatalogMutationDeps> = {},
): CoreCatalogHost {
  const deps: DesktopCatalogMutationDeps = { ...defaultDeps, ...overrides };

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
        const reconcileFailure = async (error: unknown): Promise<never> => {
          const { isWriteOutage } =
            await import('../plugins/plugin-write-outage');
          if (isWriteOutage(error)) return noFallback();
          throw error;
        };
        const outcome = await deps.route
          .addMarketplace(
            input,
            options?.reconcile === true
              ? afterUnknown
              : failClosedOn(options?.failClosed, inProcess),
          )
          .catch((error: unknown) => {
            if (key !== undefined && mayHaveCompleted(error))
              return deps.route
                .addMarketplace(input, afterUnknown)
                .catch(reconcileFailure);
            if (options?.reconcile === true) return reconcileFailure(error);
            throw error;
          });
        if (outcome.routed) {
          const served = outcome.result.success && outcome.result.data;
          if (!served)
            throw new CatalogHostRefusedError('source-provider-rejected');
          deps.refreshInventory('core.catalog.source.upsert');
          sourceId = served.marketplace.id;
        } else {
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
    deleteSource: ({ sourceId, providers, guard, failClosed }) =>
      deps.runSerialized(async () => {
        const current =
          (await base.listSources()).find(
            (source) => source.sourceId === sourceId,
          ) ?? null;
        const verdict = guard(current);
        if (verdict === 'absent' && !(await isUnlistedCachedRow(sourceId)))
          throw new CatalogHostRefusedError('source-not-found');
        if (verdict === 'builtin')
          throw new CatalogHostRefusedError('source-builtin');
        if (verdict === 'conflict')
          throw new CatalogHostRefusedError('source-conflict');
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
              failClosedOn(failClosed, inProcess),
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
        return {
          removedProviders: removal.data.removedProviders,
          alreadyAbsent,
        };
      }),
    refreshSources: (plan) => base.refreshSources(plan),
    findPlugin: async (entryId) =>
      (await findCachedPlugin(entryId)) ??
      deps.runSerialized(() => findCachedPlugin(entryId)),
    publishPluginPackage: async (target, pkg, options) => {
      const cache = await deps.service.loadMarketplacesCacheOnly();
      const marketplace = cache.success
        ? cache.data?.marketplaces.find(
            (candidate) => candidate.id === target.marketplaceId,
          )
        : undefined;
      if (marketplace === undefined)
        throw new CatalogHostRefusedError('plugin-not-found');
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
          error instanceof UnsafePluginCloneUrlError ||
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
      return {
        installed: outcome.installedProviders,
        failed: outcome.failedProviders,
      };
    },
  };
}
