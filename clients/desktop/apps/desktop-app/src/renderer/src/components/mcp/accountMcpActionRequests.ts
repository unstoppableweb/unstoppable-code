import {
  curatedMcpDesktopOnly,
  type CuratedMcpServerEntry,
} from '@canopy/protocol/mcp-catalog';
import type { McpServerIndexEntry } from '@canopy/execution-engine/types/mcp-servers';
import type { NavigationPage } from '@canopy/desktop-shared/types';
import {
  customAccountMcpPromotable,
  type UnifiedPluginEntry,
} from '@canopy/ui-app/capability';
import { mcpHasMultipleTargets } from '@canopy/ui-shared/lib/mcp-row-health';
import type { AccountMcpActionEventDetail } from '@/lib/accountMcpEvents';
import { CLOUD_SINGLE_CONFIG_REQUIRED } from './mcpManagementOperations';

export type AccountMcpConnectTarget =
  | {
      readonly row: McpServerIndexEntry;
      readonly entry?: CuratedMcpServerEntry;
    }
  | { readonly row?: undefined; readonly entry: CuratedMcpServerEntry };

export type AccountMcpActionResolution =
  | { readonly kind: 'ignore' }
  | { readonly kind: 'refuse'; readonly message: string }
  | { readonly kind: 'edit'; readonly row: McpServerIndexEntry }
  | {
      readonly kind: 'disconnect';
      readonly connectionId: string;
      readonly serverKey: string;
    }
  | { readonly kind: 'promote'; readonly row: McpServerIndexEntry }
  | { readonly kind: 'connect'; readonly target: AccountMcpConnectTarget };

const IGNORE: AccountMcpActionResolution = { kind: 'ignore' };

export function resolveAccountMcpAction(input: {
  readonly operation: AccountMcpActionEventDetail['operation'];
  readonly serverId: string;
  readonly servers: readonly McpServerIndexEntry[];
  readonly curatedEntries: readonly CuratedMcpServerEntry[];
  readonly providerHandled: (serverId: string) => boolean;
}): AccountMcpActionResolution {
  const { operation, serverId, servers, curatedEntries } = input;
  const row =
    servers.find(
      (server): boolean => server.accountConnection?.id === serverId,
    ) ?? servers.find((server): boolean => server.id === serverId);
  const entry = curatedEntries.find(
    (catalog): boolean =>
      catalog.key ===
      (row?.curatedKey ?? row?.accountConnection?.serverKey ?? serverId),
  );
  if (entry && curatedMcpDesktopOnly(entry) && operation !== 'disconnect')
    return IGNORE;
  const customPromotable =
    row !== undefined &&
    customAccountMcpPromotable(row) &&
    !input.providerHandled(row.id);
  if (
    !row?.accountConnection &&
    !row?.curatedKey &&
    !entry &&
    !customPromotable
  )
    return IGNORE;
  const connection = row?.accountConnection;
  if (operation === 'edit')
    return row && connection?.kind === 'CUSTOM'
      ? { kind: 'edit', row }
      : IGNORE;
  if (operation === 'disconnect')
    return connection && connection.status !== 'DISCONNECTED'
      ? {
          kind: 'disconnect',
          connectionId: connection.id,
          serverKey: connection.serverKey,
        }
      : IGNORE;
  if (
    operation === 'promote' &&
    (!row || connection || (!row.curatedKey && !customPromotable))
  )
    return IGNORE;
  if (operation === 'reconnect' && connection?.status !== 'REAUTH_REQUIRED')
    return IGNORE;
  if (connection?.status === 'CONNECTED' || connection?.status === 'PENDING')
    return IGNORE;
  if (customPromotable) {
    return row.configs.length > 1
      ? { kind: 'refuse', message: CLOUD_SINGLE_CONFIG_REQUIRED }
      : { kind: 'promote', row };
  }
  if (row)
    return { kind: 'connect', target: { row, ...(entry ? { entry } : {}) } };
  return operation === 'connect' && entry
    ? { kind: 'connect', target: { entry } }
    : IGNORE;
}

export function accountMcpEditableCopy(
  row: McpServerIndexEntry,
): McpServerIndexEntry | undefined {
  return row.deviceCopies?.find(
    (copy): boolean =>
      copy.accountConnectionId !== undefined &&
      copy.accountConnectionId === row.accountConnection?.id,
  );
}

export function accountRowOf(
  entry: UnifiedPluginEntry,
  servers: readonly McpServerIndexEntry[],
): McpServerIndexEntry | undefined {
  if (mcpHasMultipleTargets(entry)) return undefined;
  const connectionId = entry.integration?.connections[0]?.accountConnectionId;
  if (connectionId !== undefined)
    return servers.find(
      (server): boolean => server.accountConnection?.id === connectionId,
    );
  if (entry.ref.type !== 'local-mcp') return undefined;
  const { serverId, configId } = entry.ref;
  return servers.find(
    (server): boolean =>
      server.id === serverId &&
      server.accountConnection !== undefined &&
      server.accountConnection.configId === configId,
  );
}

export function customizeInForeground(navigation: {
  readonly activePage: NavigationPage;
  readonly settingsOpen: boolean;
  readonly coversMainShell: boolean;
}): boolean {
  return (
    navigation.activePage === 'plugins' &&
    !navigation.settingsOpen &&
    !navigation.coversMainShell
  );
}

export function customizeMcpSurfaceInForeground(surface: {
  readonly activeTab: string | null;
  readonly selectedEntryId: string | null;
  readonly selectedEntryType: UnifiedPluginEntry['ref']['type'] | undefined;
}): boolean {
  if (surface.selectedEntryId !== null)
    return (
      surface.selectedEntryType === 'local-mcp' ||
      surface.selectedEntryType === 'curated-mcp'
    );
  return surface.activeTab === 'app';
}
