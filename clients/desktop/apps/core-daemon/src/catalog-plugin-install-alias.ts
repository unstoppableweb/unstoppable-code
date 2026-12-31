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

const OP = 'core.catalog.plugin.install' as const;

export type DaemonCatalogInstallHost = Partial<
  Pick<CoreCatalogHost, 'findPlugin' | 'installPlugin'>
>;

const notHere = (): Promise<never> =>
  Promise.reject(new Error('Only the plugin install runs here.'));

export function createDaemonCatalogPluginInstallAlias(options: {
  readonly host: DaemonCatalogInstallHost;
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
