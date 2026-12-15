import { createHash } from 'node:crypto';
import type {
  CatalogPluginTarget,
  createCoreCatalogHandlers,
} from '@canopy/core-runtime/node/catalog';
import { harnessInstallItemKey } from '@canopy/protocol/plugins';
import {
  daemonPluginWriteRoute,
  type DaemonPluginWriteRoute,
} from '../lib/daemon-plugin-write-route';
import { offerCatalogRemoteControlResult } from './catalog-remote-control-results';

type AliasHandler = ReturnType<
  typeof createCoreCatalogHandlers
>['instructions']['core.catalog.plugin.install'];
type AliasResult = Awaited<ReturnType<AliasHandler>>;
type Outcome = { readonly routed: boolean; readonly result: AliasResult };

/**
 * The daemon's key for a caller's key. The daemon's operation ledger is the
 * one main's catalog runs share, so a daemon decline under the caller's own
 * key would replay into main's run of it instead of letting main install.
 */
const daemonKey = (key: string): string =>
  `core-daemon:${createHash('sha256').update(key).digest('hex')}`;

/**
 * CAN-9911 I3: `core.catalog.plugin.install` on core-daemon, served by the
 * T08 install service I1/I2 attach. Main keeps the Portal side: identical
 * installs in flight collapse onto one (as the Portal install does), and a
 * routed success releases the companion links, refreshes the inventory and
 * offers the Portal row. A decline or an unreachable daemon runs `inProcess`
 * with the caller's own key; an entry main's catalog doesn't list stays here.
 */
export function withDaemonCatalogPluginInstall(
  inProcess: AliasHandler,
  options: {
    find(entryId: string): Promise<CatalogPluginTarget | null>;
    route?: Pick<DaemonPluginWriteRoute, 'catalogInstall'>;
  },
): AliasHandler {
  const inFlight = new Map<string, Promise<Outcome>>();
  return async (params, context) => {
    const target = await options.find(params.entryId).catch(() => null);
    if (target === null) return inProcess(params, context);
    const { marketplaceId, pluginName } = target;
    // Match Portal's in-flight identity. The first caller supplies the
    // receipt key; concurrent callers with other keys share only this run.
    const collapse = JSON.stringify([
      params.entryId,
      [...params.providers].sort(),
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
          async () => inProcess(params, context),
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
