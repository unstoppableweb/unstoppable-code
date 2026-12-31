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
  type CoreCollectionEntryHost,
  createCoreCatalogHandlers,
  createCoreSkillCatalogHandlers,
  createCoreMcpRemovalHandlers,
  installedCatalogRefs,
  type CoreMcpRemovalHost,
  type CoreCatalogHost,
  type CoreSkillCatalogHost,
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

/** `core.catalog.*` on the desktop dispatcher (CAN-4123) over Electron main's stores. */
export function createCoreCatalogAdapter(options: {
  operations: OperationServicePort;
  host?: CoreCatalogHost;
  /** Host behind `core.catalog.skill.*` (CAN-4124); tests may inject one. */
  skillHost?: CoreSkillCatalogHost;
  mcpRemovalHost?: CoreMcpRemovalHost;
  /** Host behind the local `core.catalog.entry.*` (CAN-4170); tests may inject one. */
  collectionEntryHost?: CoreCollectionEntryHost;
}): DesktopDomainAdapter {
  const runs = new CatalogMutationRuns({ operations: options.operations });
  const host =
    options.host ??
    createDesktopCatalogMutationHost(createDesktopCatalogHost());
  const failClosed = (context: { caller: CanopyCallerDescriptor }): boolean =>
    isDaemonRoutableCaller(context.caller);
  const handlers = createCoreCatalogHandlers({ host, runs, failClosed });
  const skillHandlers = createCoreSkillCatalogHandlers({
    host: options.skillHost ?? createDesktopSkillCatalogHost(),
    runs,
  });
  // Tests may inject a host; production serves removal on core-daemon.
  const removal = options.mcpRemovalHost
    ? createCoreMcpRemovalHandlers(options.mcpRemovalHost)
    : undefined;
  // CAN-9911: served by core-daemon, which owns the port preference; main
  // keeps only the listener, answering the daemon's proxy host requests.
  const proxy = createDaemonMcpProxyHandlers();
  const collectionEntries = createCoreCollectionEntryHandlers({
    host: options.collectionEntryHost ?? createDesktopCollectionEntryHost(),
    runs,
    installed: async () =>
      installedCatalogRefs(
        await (
          await import('../services/plugin-catalog-service')
        ).buildCachedPluginCatalog(),
      ),
  });
  // CAN-3166 L7-A: daemon is the sole writer; an unreachable or latched daemon
  // throws unavailable with no in-process call.
  const harnessInstalls = withDaemonMcpHarnessInstalls();
  // CAN-9911 L5: a key main already recorded replays here.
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
      // Both production reads use the daemon, which keeps the one-use pin
      // for force (CAN-10223); main keeps only its owner fence.
      'core.catalog.mcpServer.removal.candidates': removal
        ? removal.queries['core.catalog.mcpServer.removal.candidates']
        : (params) => listRemovalCandidatesInDaemon(params),
      'core.catalog.mcpServer.removal.inspect': removal
        ? removal.queries['core.catalog.mcpServer.removal.inspect']
        : async ({ serverId }) => {
            const { mcpConfigRepository } = await import('../mcp/config-store');
            return mcpConfigRepository.withServerMutation(serverId, () =>
              mcpConfigRepository.inspectRemoval(serverId),
            );
          },
      ...harnessInstalls.queries,
      ...proxy.queries,
      // CAN-9911 T05: served only by core-daemon, for every admitted caller;
      // an injected host (tests) serves in process.
      'core.catalog.snapshot.get': options.host
        ? handlers.queries['core.catalog.snapshot.get']
        : daemonCatalogSnapshot,
      'core.catalog.selection.get': options.host
        ? handlers.queries['core.catalog.selection.get']
        : daemonCatalogSelectionGet,
      // CAN-9057 / CAN-9913: the production host's source list is read on the
      // daemon through the Lane 7 seam where selected; gate-off platforms
      // (Windows) return null and stay in process.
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
      'core.catalog.skill.list': options.skillHost
        ? skillHandlers.queries['core.catalog.skill.list']
        : withDaemonSkillCatalogList(
            skillHandlers.queries['core.catalog.skill.list'],
          ),
      ...(options.skillHost
        ? skillHandlers.queries
        : withDaemonSkillReads(skillHandlers.queries)),
      // CAN-9911 S-E1/S-E2: the management and entry reads on the daemon.
      'core.catalog.entry.get': options.collectionEntryHost
        ? collectionEntries.queries['core.catalog.entry.get']
        : withDaemonCollectionEntryGet(
            collectionEntries.queries['core.catalog.entry.get'],
          ),
    },
    instructions: {
      // CAN-10223: served by core-daemon, fail closed (no in-process
      // fallback, q-69). Main clears the OAuth tokens it still holds between
      // the daemon's custody and confirm steps. Not under the shared
      // handler's catch-all, so the route's outage stays typed.
      'core.catalog.mcpServer.removal.force': removal
        ? removal.instructions['core.catalog.mcpServer.removal.force']
        : async (request, context) => {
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
      // CAN-9911 L5: on the daemon; in process when it declines first.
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
      // CAN-9911 I3: on core-daemon's install service; main keeps the Portal
      // side and runs it when the daemon declines.
      'core.catalog.plugin.install': options.host
        ? handlers.instructions['core.catalog.plugin.install']
        : catalogPluginInstallAlias(
            handlers.instructions['core.catalog.plugin.install'],
            { host, runs, failClosed },
          ),
      // CAN-9911 S-E3a: a plugin without a package is served only by
      // core-daemon; a skill and a plugin with a package stay in process.
      'core.catalog.entry.publish': options.host
        ? handlers.instructions['core.catalog.entry.publish']
        : withDaemonPluginPublish(
            handlers.instructions['core.catalog.entry.publish'],
          ),
      // CAN-9911: served only by core-daemon, for every admitted caller;
      // an injected host (tests) serves in process.
      'core.catalog.entry.unpublish': options.host
        ? handlers.instructions['core.catalog.entry.unpublish']
        : daemonCatalogEntryUnpublish,
      // CAN-9911 S-E2: on the daemon, in process when it declines.
      'core.catalog.entry.upsert': options.collectionEntryHost
        ? collectionEntries.instructions['core.catalog.entry.upsert']
        : withDaemonCollectionEntryUpsert(
            collectionEntries.instructions['core.catalog.entry.upsert'],
          ),
      // CAN-9911 S-E1: both delete modes on the daemon.
      'core.catalog.entry.delete': options.collectionEntryHost
        ? collectionEntries.instructions['core.catalog.entry.delete']
        : withDaemonCollectionEntryDelete(
            collectionEntries.instructions['core.catalog.entry.delete'],
          ),
      // CAN-9911 L5: `mode: 'install'` runs on core-daemon; `analyze` and `commit` stay in main's in-process analysis map.
      'core.catalog.entry.import': options.collectionEntryHost
        ? collectionEntries.instructions['core.catalog.entry.import']
        : withDaemonCollectionEntryImport(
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
      'core.catalog.skill.install': options.skillHost
        ? skillHandlers.instructions['core.catalog.skill.install']
        : daemonSkillWrites['core.catalog.skill.install'],
      'core.catalog.skill.update': options.skillHost
        ? skillHandlers.instructions['core.catalog.skill.update']
        : daemonSkillWrites['core.catalog.skill.update'],
      'core.catalog.skill.remove': options.skillHost
        ? skillHandlers.instructions['core.catalog.skill.remove']
        : daemonSkillWrites['core.catalog.skill.remove'],
      'core.catalog.skill.custom.save': options.skillHost
        ? skillHandlers.instructions['core.catalog.skill.custom.save']
        : daemonSkillWrites['core.catalog.skill.custom.save'],
      'core.catalog.skill.updates.check': options.skillHost
        ? skillHandlers.instructions['core.catalog.skill.updates.check']
        : daemonSkillWrites['core.catalog.skill.updates.check'],
    },
  };
}
