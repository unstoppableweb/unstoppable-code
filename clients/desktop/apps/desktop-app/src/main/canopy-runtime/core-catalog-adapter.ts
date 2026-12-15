import { createDesktopMcpRemovalHost } from './core-mcp-removal-host';
import {
  CatalogMutationRuns,
  createCoreCollectionEntryHandlers,
  type CoreCollectionEntryHost,
  createCoreCatalogHandlers,
  createCoreSkillCatalogHandlers,
  createCoreMcpRemovalHandlers,
  type CoreMcpRemovalHost,
  type CoreCatalogHost,
  type CoreSkillCatalogHost,
} from '@canopy/core-runtime/node/catalog';
import type { OperationServicePort } from '@canopy/core-runtime/node/operations';
import {
  createDesktopCatalogHost,
  installedCatalogRefs,
  type DesktopCatalogHostDeps,
} from './core-catalog-host';
import { createDesktopCatalogMutationHost } from './core-catalog-mutation-host';
import { createDesktopSkillCatalogHost } from './core-skill-catalog-host';
import {
  createDesktopMcpProxyHandlers,
  createDesktopMcpProxyHost,
  type DesktopMcpProxyHost,
} from './core-mcp-proxy-host';
import { createDesktopCollectionEntryHost } from './core-collection-entry-host';
import type { DesktopDomainAdapter } from './desktop-runtime';
import { listRemovalCandidatesInDaemon } from '../lib/daemon-mcp-curated-route';
import { withDaemonMcpHarnessInstalls } from '../lib/daemon-mcp-harness-install-route';
import {
  DAEMON_DOMAIN_IDS,
  requireDaemonDomainRoute,
} from './electron-daemon-runtime-client';
import type { CatalogSourceDaemonRoute } from './daemon-catalog-reads-cutover';
import {
  withDaemonCollectionEntryDelete,
  withDaemonCollectionEntryGet,
  withDaemonCollectionEntryUpsert,
} from './daemon-collection-entry-route';

/** `core.catalog.*` on the desktop dispatcher (CAN-4123) over Electron main's stores. */
export function createCoreCatalogAdapter(options: {
  operations: OperationServicePort;
  host?: CoreCatalogHost;
  /** Host behind `core.catalog.skill.*` (CAN-4124); tests may inject one. */
  skillHost?: CoreSkillCatalogHost;
  mcpRemovalHost?: CoreMcpRemovalHost;
  /** Host behind the in-process `core.catalog.mcpServer.proxy.*` (CAN-9911); tests may inject one. */
  mcpProxyHost?: DesktopMcpProxyHost;
  /** Host behind the local `core.catalog.entry.*` (CAN-4170); tests may inject one. */
  collectionEntryHost?: CoreCollectionEntryHost;
  dispatchWorkspacePluginsUpdate: DesktopCatalogHostDeps['dispatchWorkspacePluginsUpdate'];
}): DesktopDomainAdapter {
  const runs = new CatalogMutationRuns({ operations: options.operations });
  const host =
    options.host ??
    createDesktopCatalogMutationHost(
      createDesktopCatalogHost({
        dispatchWorkspacePluginsUpdate: options.dispatchWorkspacePluginsUpdate,
      }),
    );
  const handlers = createCoreCatalogHandlers({ host, runs });
  const skillHandlers = createCoreSkillCatalogHandlers({
    host: options.skillHost ?? createDesktopSkillCatalogHost(),
    runs,
  });
  const removal = createCoreMcpRemovalHandlers(
    options.mcpRemovalHost ?? createDesktopMcpRemovalHost(),
  );
  const proxy = createDesktopMcpProxyHandlers(
    options.mcpProxyHost ?? createDesktopMcpProxyHost(),
  );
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
  return {
    queries: {
      // Both production reads use the daemon. Main keeps the one-use pin
      // for force, which still requires its separate grant and OAuth owner.
      'core.catalog.mcpServer.removal.candidates': options.mcpRemovalHost
        ? removal.queries['core.catalog.mcpServer.removal.candidates']
        : (params) => listRemovalCandidatesInDaemon(params),
      'core.catalog.mcpServer.removal.inspect': options.mcpRemovalHost
        ? removal.queries['core.catalog.mcpServer.removal.inspect']
        : async ({ serverId }) => {
            const { mcpConfigRepository } = await import('../mcp/config-store');
            return mcpConfigRepository.withServerMutation(serverId, () =>
              mcpConfigRepository.inspectRemoval(serverId),
            );
          },
      ...harnessInstalls.queries,
      ...proxy.queries,
      'core.catalog.snapshot.get': (params, context) =>
        handlers.queries['core.catalog.snapshot.get'](params, context),
      'core.catalog.selection.get': (params, context) =>
        handlers.queries['core.catalog.selection.get'](params, context),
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
      'core.catalog.skill.list': (params, context) =>
        skillHandlers.queries['core.catalog.skill.list'](params, context),
      'core.catalog.skill.read': (params, context) =>
        skillHandlers.queries['core.catalog.skill.read'](params, context),
      'core.catalog.skill.files.list': (params, context) =>
        skillHandlers.queries['core.catalog.skill.files.list'](params, context),
      'core.catalog.skill.file.read': (params, context) =>
        skillHandlers.queries['core.catalog.skill.file.read'](params, context),
      'core.catalog.skill.discover': (params, context) =>
        skillHandlers.queries['core.catalog.skill.discover'](params, context),
      // CAN-9911 S-E1/S-E2: the management and entry reads on the daemon.
      'core.catalog.entry.get': options.collectionEntryHost
        ? collectionEntries.queries['core.catalog.entry.get']
        : withDaemonCollectionEntryGet(
            collectionEntries.queries['core.catalog.entry.get'],
          ),
    },
    instructions: {
      // Keep MCP removal force in Electron main alongside inspect until the
      // MCP config and OAuth token store rows flip to daemon ownership.
      ...removal.instructions,
      ...harnessInstalls.instructions,
      ...proxy.instructions,
      'core.catalog.selection.update': (params, context) =>
        handlers.instructions['core.catalog.selection.update'](params, context),
      'core.catalog.source.upsert': (params, context) =>
        handlers.instructions['core.catalog.source.upsert'](params, context),
      'core.catalog.source.delete': (params, context) =>
        handlers.instructions['core.catalog.source.delete'](params, context),
      'core.catalog.source.refresh': (params, context) =>
        handlers.instructions['core.catalog.source.refresh'](params, context),
      'core.catalog.plugin.install': (params, context) =>
        handlers.instructions['core.catalog.plugin.install'](params, context),
      'core.catalog.entry.publish': (params, context) =>
        handlers.instructions['core.catalog.entry.publish'](params, context),
      'core.catalog.entry.unpublish': (params, context) =>
        handlers.instructions['core.catalog.entry.unpublish'](params, context),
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
      'core.catalog.entry.import': (params, context) =>
        collectionEntries.instructions['core.catalog.entry.import'](
          params,
          context,
        ),
      'core.catalog.skill.install': (params, context) =>
        skillHandlers.instructions['core.catalog.skill.install'](
          params,
          context,
        ),
      'core.catalog.skill.update': (params, context) =>
        skillHandlers.instructions['core.catalog.skill.update'](
          params,
          context,
        ),
      'core.catalog.skill.remove': (params, context) =>
        skillHandlers.instructions['core.catalog.skill.remove'](
          params,
          context,
        ),
      'core.catalog.skill.custom.save': (params, context) =>
        skillHandlers.instructions['core.catalog.skill.custom.save'](
          params,
          context,
        ),
      'core.catalog.skill.updates.check': (params, context) =>
        skillHandlers.instructions['core.catalog.skill.updates.check'](
          params,
          context,
        ),
    },
  };
}
