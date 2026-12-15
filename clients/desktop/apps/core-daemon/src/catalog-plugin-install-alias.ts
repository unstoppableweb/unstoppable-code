import {
  CanopyOperationError,
  defineRuntimeModule,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { createCoreCatalogHandlers } from '@canopy/core-runtime/node/catalog/handlers';
import type { CoreCatalogHost } from '@canopy/core-runtime/node/catalog/host';
import { CatalogMutationRuns } from '@canopy/core-runtime/node/catalog/mutation-runs';
import type { OperationServicePort } from '@canopy/core-runtime/node/operations';
import {
  CORE_CATALOG_PLUGIN_WRITE_CODES,
  CORE_CATALOG_PLUGIN_WRITE_GRANTS,
  CORE_CATALOG_SOURCE_INSTRUCTION_DEFINITIONS,
} from '@canopy/protocol/canopy-core';

/*
 * CAN-9911 I3: the catalog install alias, `core.catalog.plugin.install`, on
 * the daemon. Its host is the T08 install service instance I1/I2 attach
 * (plugin-install-host.ts), so the alias, installExternal and installBuiltIn
 * share one queue, one D3 lock and one plugins-cache writer. Main keeps the
 * Portal presentation and the companion links. Until the host attaches, the
 * alias refuses hostUnattached before its operation ledger records anything.
 */

const OP = 'core.catalog.plugin.install' as const;

/** Attached late, with the install host; empty while unattached. */
export type DaemonCatalogInstallHost = Partial<
  Pick<CoreCatalogHost, 'findPlugin' | 'installPlugin'>
>;

const notHere = (): Promise<never> =>
  Promise.reject(new Error('Only the plugin install runs here.'));

export function createDaemonCatalogPluginInstallAlias(options: {
  readonly host: DaemonCatalogInstallHost;
  /** The daemon's operation ledger; main's owner session claims core.catalog. */
  readonly operations: OperationServicePort;
}): RuntimeModule {
  const { host } = options;
  const install = createCoreCatalogHandlers({
    host: {
      snapshot: notHere,
      readSelection: notHere,
      replaceGlobalSelection: notHere,
      replaceWorkspaceSelection: notHere,
      listSources: notHere,
      addGitSource: notHere,
      deleteSource: notHere,
      refreshSources: notHere,
      findPlugin: (entryId) => host.findPlugin?.(entryId) ?? notHere(),
      installPlugin: (target, providers) =>
        host.installPlugin?.(target, providers) ?? notHere(),
    },
    runs: new CatalogMutationRuns({
      operations: options.operations,
      ownerRegistered: true,
    }),
  }).instructions[OP];
  return defineRuntimeModule({
    name: 'core.catalog.plugin.install-alias',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: { [OP]: CORE_CATALOG_SOURCE_INSTRUCTION_DEFINITIONS[OP] },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        [OP]: async (params, context) => {
          // Only main's proven peer, which keeps the Portal effects.
          if (
            !context.caller.grants.includes(
              CORE_CATALOG_PLUGIN_WRITE_GRANTS.local,
            )
          )
            throw new CanopyOperationError({
              kind: 'permission_denied',
              message: 'Plugins are installed through the desktop app.',
              retry: { kind: 'never' },
            });
          if (!host.findPlugin || !host.installPlugin)
            throw new CanopyOperationError({
              kind: 'capability_unavailable',
              code: CORE_CATALOG_PLUGIN_WRITE_CODES.hostUnattached,
              message:
                'Plugin and marketplace writes are handled by the owning desktop host.',
              retry: { kind: 'never' },
            });
          return install(params, context);
        },
      },
      streams: {},
    },
  });
}
