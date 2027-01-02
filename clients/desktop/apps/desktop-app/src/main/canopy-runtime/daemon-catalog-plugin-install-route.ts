import { createHash } from 'node:crypto';
import {
  type CatalogMutationRuns,
  type CatalogPluginTarget,
  type CoreCatalogHost,
  createCoreCatalogHandlers,
} from '@canopy/core-runtime/node/catalog';
import { harnessInstallItemKey } from '@canopy/protocol/plugins';
import {
  daemonPluginWriteRoute,
  type DaemonPluginWriteRoute,
} from '../lib/daemon-plugin-write-route';
import { catalogWriteOutageError } from './core-catalog-mutation-host';

type AliasHandler = ReturnType<
  typeof createCoreCatalogHandlers
>['instructions']['core.catalog.plugin.install'];
type AliasResult = Awaited<ReturnType<AliasHandler>>;
type AliasContext = Parameters<AliasHandler>[1];
type Outcome = { readonly routed: boolean; readonly result: AliasResult };

const daemonKey = (key: string): string =>
  `core-daemon:${createHash('sha256').update(key).digest('hex')}`;

export function catalogPluginInstallAlias(
  inProcess: AliasHandler,
  options: {
    host: CoreCatalogHost;
    runs: CatalogMutationRuns;
    failClosed: (context: AliasContext) => boolean;
    route?: Pick<DaemonPluginWriteRoute, 'catalogInstall'>;
  },
): AliasHandler {
  const { host, runs, failClosed, route } = options;
  return withDaemonCatalogPluginInstall(inProcess, {
    find: (entryId) => host.findPlugin(entryId),
    failClosed,
    missed: createCoreCatalogHandlers({
      host: { ...host, findPlugin: () => Promise.resolve(null) },
      runs,
      failClosed,
    }).instructions['core.catalog.plugin.install'],
    ...(route !== undefined && { route }),
  });
}

export function withDaemonCatalogPluginInstall(
  inProcess: AliasHandler,
  options: {
    find(entryId: string): Promise<CatalogPluginTarget | null>;
    route?: Pick<DaemonPluginWriteRoute, 'catalogInstall'>;
    failClosed?: (context: AliasContext) => boolean;
    missed?: AliasHandler;
  },
): AliasHandler {
  const inFlight = new Map<string, Promise<Outcome>>();
  return async (params, context) => {
    const failClosed = options.failClosed?.(context) === true;
    const target = await options.find(params.entryId).catch(() => null);
    if (target === null)
      return (failClosed ? (options.missed ?? inProcess) : inProcess)(
        params,
        context,
      );
    const { marketplaceId, pluginName } = target;
    const collapse = JSON.stringify([
      params.entryId,
      [...params.providers].sort(),
      failClosed,
    ]);
    let shared = inFlight.get(collapse);
    if (shared === undefined) {
      const item = { kind: 'plugin' as const, marketplaceId, pluginName };
      const send = async (): Promise<Outcome> => {
        const links = await import('../plugins/harness-install-runtime');
        links.noteDirectPluginAdd(harnessInstallItemKey(item));
        const outcome = await (
          options.route ?? daemonPluginWriteRoute
        ).catalogInstall(
          {
            entryId: params.entryId,
            providers: params.providers,
            idempotencyKey: daemonKey(params._meta.idempotencyKey),
          },
          async (fallback) => {
            if (failClosed && fallback?.outage !== undefined)
              throw catalogWriteOutageError(fallback.outage);
            return inProcess(params, context);
          },
        );
        if (outcome.routed) {
          (
            await import('../plugins/invocable-inventory-service')
          ).refreshInvocableInventoryAfterMutation(
            'core.catalog.plugin.install',
          );
          await links.releasePluginCompanionLinks(item);
        }
        return outcome;
      };
      const running: Promise<Outcome> = send().finally(() => {
        if (inFlight.get(collapse) === running) inFlight.delete(collapse);
      });
      inFlight.set(collapse, running);
      shared = running;
    }
    return (await shared).result;
  };
}
