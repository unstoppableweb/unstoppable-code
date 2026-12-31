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
import { offerCatalogRemoteControlResult } from './catalog-remote-control-results';

type AliasHandler = ReturnType<
  typeof createCoreCatalogHandlers
>['instructions']['core.catalog.plugin.install'];
type AliasResult = Awaited<ReturnType<AliasHandler>>;
type AliasContext = Parameters<AliasHandler>[1];
type Outcome = { readonly routed: boolean; readonly result: AliasResult };

/**
 * The daemon's key for a caller's key. The daemon's operation ledger is the
 * one main's catalog runs share, so a daemon decline under the caller's own
 * key would replay into main's run of it instead of letting main install.
 */
const daemonKey = (key: string): string =>
  `core-daemon:${createHash('sha256').update(key).digest('hex')}`;

/**
 * CAN-9913: the desktop alias over main's own `core.catalog.plugin.install`
 * handler. A `failClosed` caller's miss runs that handler over a host that
 * lists nothing: on the same ledger it replays a key's receipt or answers the
 * typed not found, and never installs, since `inProcess` would look the entry
 * up again and could install it while the daemon is out.
 */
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

/**
 * CAN-9911 I3: `core.catalog.plugin.install` on core-daemon, served by the
 * T08 install service I1/I2 attach. Main keeps the Portal side: identical
 * installs in flight collapse onto one (as the Portal install does), and a
 * routed success releases the companion links, refreshes the inventory and
 * offers the Portal row. A decline or an unreachable daemon runs `inProcess`
 * with the caller's own key; an entry main's catalog doesn't list stays here.
 * CAN-9913: for a caller `failClosed` names (main's own windows), a pre-send
 * outage refuses with `unavailable` instead, and an entry main's catalog
 * doesn't list (or can't read) runs `missed`, which can't install; a daemon
 * hand-back still runs in main. Window and other callers never share this
 * alias's in-flight run.
 */
export function withDaemonCatalogPluginInstall(
  inProcess: AliasHandler,
  options: {
    find(entryId: string): Promise<CatalogPluginTarget | null>;
    route?: Pick<DaemonPluginWriteRoute, 'catalogInstall'>;
    /** CAN-9913: callers whose pre-send outage refuses instead of running here. */
    failClosed?: (context: AliasContext) => boolean;
    /** CAN-9913: such a caller's miss (see `catalogPluginInstallAlias`). */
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
    // Match Portal's in-flight identity. The first caller supplies the
    // receipt key; concurrent callers with other keys share only this run.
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
        // Fenced before the daemon's effect, so no Add in flight links it.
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
    const outcome = await shared;
    if (outcome.routed) {
      const row = await import('../services/plugin-catalog-service')
        .then((portal) =>
          portal.remoteControlPluginRow(marketplaceId, pluginName),
        )
        .catch(() => undefined);
      if (row !== undefined) offerCatalogRemoteControlResult(row);
    }
    return outcome.result;
  };
}
