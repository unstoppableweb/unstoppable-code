'use client';

import { useMemo } from 'react';
import { curatedMcpDesktopOnly } from '@canopy/protocol/mcp-catalog';
import {
  isAccountMcpAuthorizationPending,
  isDefaultAccountMcpConnection,
  type McpServerIndexEntry,
} from '@canopy/protocol/mcp-servers';
import {
  useMcpNeedsYouConnectFinish,
  type McpNeedsYouAccount,
  type McpNeedsYouHost,
} from '@canopy/ui-app/capability';
import type { CloudMcpCatalog } from './use-cloud-mcp-catalog';
import { useCloudUseHere } from './use-cloud-use-here';

export function useMcpNeedsYouHost({
  catalog,
  deviceRows,
  openConnect,
  openAccount,
  signIn,
}: {
  catalog: CloudMcpCatalog | null;
  deviceRows: readonly McpServerIndexEntry[];
  openConnect: McpNeedsYouHost['openConnect'];
  openAccount: McpNeedsYouHost['openAccount'];
  signIn: McpNeedsYouHost['signIn'];
}): McpNeedsYouHost {
  const accounts = useMemo(
    (): McpNeedsYouHost['accounts'] =>
      // A failed or incomplete account read is unknown, which keeps the
      // recommendations it can't rule out; null only while it first loads.
      !catalog?.canConnect
        ? null
        : catalog.phase === 'error' ||
            (catalog.phase === 'ready' && catalog.connectionRead == null)
          ? 'unknown'
          : catalog.phase === 'ready'
            ? catalog.connections.map((connection): McpNeedsYouAccount => {
                const curated = catalog.curatedServers.find(
                  (entry): boolean => entry.key === connection.serverKey,
                );
                return {
                  connectionId: connection.id,
                  serverKey: connection.serverKey,
                  configId: connection.configId,
                  name: connection.displayName,
                  label: connection.label ?? null,
                  isDefault: isDefaultAccountMcpConnection(connection),
                  state:
                    (connection.kind === 'CURATED' && !curated) ||
                    (curated && curatedMcpDesktopOnly(curated))
                      ? 'unavailable'
                      : connection.enabled === false
                        ? 'disabled'
                        : connection.status === 'REAUTH_REQUIRED'
                          ? 'expired'
                          : connection.status === 'CONNECTED'
                            ? 'connected'
                            : 'unusable',
                  // Still signing in only while its authorization is pending:
                  // one refused, denied or disconnected has ended, and a
                  // Connect waiting on it stops rather than wait for a later
                  // sign-in.
                  signingIn:
                    connection.status === 'PENDING' &&
                    isAccountMcpAuthorizationPending(connection),
                };
              })
            : null,
    [catalog],
  );
  const cloudUseHere = useCloudUseHere(
    Array.isArray(accounts) ? accounts : null,
  );
  const host = useMemo(
    (): McpNeedsYouHost => ({
      accounts,
      ...cloudUseHere,
      selectsUsableAccount: (): null => null,
      hasDeviceCopy: (serverKey): boolean =>
        deviceRows.some(
          (row): boolean =>
            row.scope !== 'account' && row.curatedKey === serverKey,
        ),
      openConnect,
      catalogDesktopOnlyKeys: new Set(
        catalog?.curatedServers
          .filter(curatedMcpDesktopOnly)
          .map((entry) => entry.key),
      ),
      canConnect: (serverKey, desktopOnly): boolean =>
        catalog?.canConnect === true &&
        catalog.phase === 'ready' &&
        (desktopOnly ||
          catalog.curatedServers.some(
            (entry): boolean => entry.key === serverKey,
          )),
      connectorsLoaded: catalog?.phase === 'ready',
      openAccount,
      signIn,
      addAnotherAccount: openConnect,
    }),
    [
      accounts,
      cloudUseHere,
      catalog,
      deviceRows,
      openConnect,
      openAccount,
      signIn,
    ],
  );
  return useMcpNeedsYouConnectFinish(host);
}
