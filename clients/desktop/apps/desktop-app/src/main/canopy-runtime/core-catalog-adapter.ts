import { forceDesktopMcpRemoval } from './core-mcp-removal-host';
import {
  forcedRemovalError,
  removalAuthorizationError,
} from '@canopy/core-runtime/node/catalog/mcp-removal-handlers';
import {
  MCP_REMOVAL_GRANT,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  CatalogMutationRuns,
  createCoreCollectionEntryHandlers,
  createCoreCatalogHandlers,
  createCoreSkillCatalogHandlers,
  installedCatalogRefs,
  type CoreCatalogHost,
} from '@canopy/core-runtime/node/catalog';
import type { OperationServicePort } from '@canopy/core-runtime/node/operations';
import { createDesktopCatalogHost } from './core-catalog-host';
import { createDesktopCatalogMutationHost } from './core-catalog-mutation-host';
import { isDaemonRoutableCaller } from './daemon-routable-caller';
import { createDesktopSkillCatalogHost } from './core-skill-catalog-host';
import { createDaemonMcpProxyHandlers } from '../lib/daemon-mcp-proxy-route';
import { createDesktopCollectionEntryHost } from './core-collection-entry-host';
import type { DesktopDomainAdapter } from './desktop-runtime';
import {
  withDaemonSkillCatalogList,
  withDaemonSkillReads,
} from '../lib/daemon-skill-catalog-route';
import { createDaemonSkillCatalogWriteHandlers } from '../lib/daemon-skill-write-route';
import { listRemovalCandidatesInDaemon } from '../lib/daemon-mcp-curated-route';
import { withDaemonMcpHarnessInstalls } from '../lib/daemon-mcp-harness-install-route';
import {
  DAEMON_DOMAIN_IDS,
  requireDaemonDomainRoute,
} from './electron-daemon-runtime-client';
import type { CatalogSourceDaemonRoute } from './daemon-catalog-reads-cutover';
import {
  daemonCatalogEntryUnpublish,
  daemonCatalogSelectionGet,
  daemonCatalogSelectionUpdate,
  daemonCatalogSnapshot,
  withDaemonPluginPublish,
} from '../lib/daemon-catalog-selection-route';
import { catalogPluginInstallAlias } from './daemon-catalog-plugin-install-route';
import {
  withDaemonCollectionEntryDelete,
  withDaemonCollectionEntryGet,
  withDaemonCollectionEntryImport,
  withDaemonCollectionEntryUpsert,
} from './daemon-collection-entry-route';
import {
  defaultCatalogSourceWriteSteps,
  withDaemonCatalogSourceDelete,
  withDaemonCatalogSourceRefresh,
  withDaemonCatalogSourceUpsert,
} from './daemon-catalog-source-write-route';

export function createCoreCatalogAdapter(options: {
  operations: OperationServicePort;
  host?: CoreCatalogHost;
}): DesktopDomainAdapter {
  const runs = new CatalogMutationRuns({ operations: options.operations });
  const host =
    options.host ??
    createDesktopCatalogMutationHost(createDesktopCatalogHost());
  const failClosed = (context: { caller: CanopyCallerDescriptor }): boolean =>
    isDaemonRoutableCaller(context.caller);
  const handlers = createCoreCatalogHandlers({ host, runs, failClosed });
  const { queries: skillQueries } = createCoreSkillCatalogHandlers({
    host: createDesktopSkillCatalogHost(),
    runs,
  });
  const proxy = createDaemonMcpProxyHandlers();
  const collectionEntries = createCoreCollectionEntryHandlers({
    host: createDesktopCollectionEntryHost(),
    runs,
    installed: async () =>
      installedCatalogRefs(
        await (
          await import('../services/plugin-catalog-service')
        ).buildCachedPluginCatalog(),
      ),
  });
  const harnessInstalls = withDaemonMcpHarnessInstalls();
  const sourceSteps = defaultCatalogSourceWriteSteps(
    async (kind, params, context) =>
      (await runs.receiptState({ kind, context, params })) !== 'none',
    async (sourceId) =>
      (await host.listSources()).some((source) => source.sourceId === sourceId),
    (operationId, signal) =>
      options.operations.waitForTerminal(operationId, signal),
    (params, context) =>
      runs.lookupReceipt({
        kind: 'core.catalog.source.refresh',
        context,
        params,
      }),
  );
  const daemonSkillWrites = createDaemonSkillCatalogWriteHandlers();
  return {
    queries: {
      'core.catalog.mcpServer.removal.candidates': (params) =>
        listRemovalCandidatesInDaemon(params),
      'core.catalog.mcpServer.removal.inspect': async ({ serverId }) => {
        const { mcpConfigRepository } = await import('../mcp/config-store');
        return mcpConfigRepository.withServerMutation(serverId, () =>
          mcpConfigRepository.inspectRemoval(serverId),
        );
      },
      ...harnessInstalls.queries,
      ...proxy.queries,
      'core.catalog.snapshot.get': options.host
        ? handlers.queries['core.catalog.snapshot.get']
        : daemonCatalogSnapshot,
      'core.catalog.selection.get': options.host
        ? handlers.queries['core.catalog.selection.get']
        : daemonCatalogSelectionGet,
      'core.catalog.source.list': options.host
        ? handlers.queries['core.catalog.source.list']
        : (params, context) => {
            const daemonRoute =
              requireDaemonDomainRoute<CatalogSourceDaemonRoute>(
                DAEMON_DOMAIN_IDS.catalog,
              );
            return daemonRoute
              ? daemonRoute.withDaemonCatalogSourceList(
                  handlers.queries['core.catalog.source.list'],
                )(params, context)
              : handlers.queries['core.catalog.source.list'](params, context);
          },
      'core.catalog.skill.list': withDaemonSkillCatalogList(
        skillQueries['core.catalog.skill.list'],
      ),
      ...withDaemonSkillReads(skillQueries),
      'core.catalog.entry.get': withDaemonCollectionEntryGet(
        collectionEntries.queries['core.catalog.entry.get'],
      ),
    },
    instructions: {
      'core.catalog.mcpServer.removal.force': async (request, context) => {
        if (!context.caller.grants.includes(MCP_REMOVAL_GRANT))
          throw removalAuthorizationError();
        try {
          return await forceDesktopMcpRemoval({
            serverId: request.serverId,
            mode: request.mode,
            ...(request.finishUninstall ? { finishUninstall: true } : {}),
            ...(request.inspectedState !== undefined
              ? { inspectedState: request.inspectedState }
              : { recoveryId: request.recoveryId }),
          });
        } catch (error) {
          throw forcedRemovalError(error);
        }
      },
      ...harnessInstalls.instructions,
      ...proxy.instructions,
      'core.catalog.selection.update': options.host
        ? handlers.instructions['core.catalog.selection.update']
        : daemonCatalogSelectionUpdate,
      'core.catalog.source.upsert': options.host
        ? handlers.instructions['core.catalog.source.upsert']
        : withDaemonCatalogSourceUpsert(
            handlers.instructions['core.catalog.source.upsert'],
            sourceSteps,
          ),
      'core.catalog.source.delete': options.host
        ? handlers.instructions['core.catalog.source.delete']
        : withDaemonCatalogSourceDelete(
            handlers.instructions['core.catalog.source.delete'],
            sourceSteps,
          ),
      'core.catalog.source.refresh': options.host
        ? handlers.instructions['core.catalog.source.refresh']
        : withDaemonCatalogSourceRefresh(sourceSteps),
      'core.catalog.plugin.install': options.host
        ? handlers.instructions['core.catalog.plugin.install']
        : catalogPluginInstallAlias(
            handlers.instructions['core.catalog.plugin.install'],
            { host, runs, failClosed },
          ),
      'core.catalog.entry.publish': options.host
        ? handlers.instructions['core.catalog.entry.publish']
        : withDaemonPluginPublish(
            handlers.instructions['core.catalog.entry.publish'],
          ),
      'core.catalog.entry.unpublish': options.host
        ? handlers.instructions['core.catalog.entry.unpublish']
        : daemonCatalogEntryUnpublish,
      'core.catalog.entry.upsert': withDaemonCollectionEntryUpsert(
        collectionEntries.instructions['core.catalog.entry.upsert'],
      ),
      'core.catalog.entry.delete': withDaemonCollectionEntryDelete(
        collectionEntries.instructions['core.catalog.entry.delete'],
      ),
      'core.catalog.entry.import': withDaemonCollectionEntryImport(
        collectionEntries.instructions['core.catalog.entry.import'],
        async (params, context) =>
          (
            await runs.lookupReceipt({
              kind: 'core.catalog.entry.import',
              params,
              context,
            })
          ).status !== 'none',
      ),
      'core.catalog.skill.install':
        daemonSkillWrites['core.catalog.skill.install'],
      'core.catalog.skill.update':
        daemonSkillWrites['core.catalog.skill.update'],
      'core.catalog.skill.remove':
        daemonSkillWrites['core.catalog.skill.remove'],
      'core.catalog.skill.custom.save':
        daemonSkillWrites['core.catalog.skill.custom.save'],
      'core.catalog.skill.updates.check':
        daemonSkillWrites['core.catalog.skill.updates.check'],
    },
  };
}
