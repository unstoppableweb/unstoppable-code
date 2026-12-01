import type { AccountMcpConnection } from '@canopy/protocol/mcp-servers';
import type { CuratedMcpServerEntry } from '@canopy/protocol/mcp-catalog';
import type { RemoteControlMcpPanelServer } from './remote-control-mcp-connection-panel';

export type AccountMcpNavigationRequest =
  | { readonly kind: 'none' }
  | { readonly kind: 'invalid' }
  | {
      readonly kind: 'target';
      readonly serverKey: string;
      readonly configId: string;
    };

export function parseAccountMcpNavigation(
  params: URLSearchParams,
): AccountMcpNavigationRequest {
  const keys = params.getAll('mcpServer');
  const configs = params.getAll('mcpConfig');
  if (!keys.length && !configs.length) return { kind: 'none' };
  // Query values are already decoded. Never decode twice or treat a partial target as a default.
  const valid = (value: string | undefined): value is string =>
    value !== undefined &&
    value.trim().length > 0 &&
    value.length <= 512 &&
    !/[\u0000-\u001f\u007f\\]/.test(value);
  if (
    keys.length !== 1 ||
    configs.length !== 1 ||
    !valid(keys[0]) ||
    !valid(configs[0])
  )
    return { kind: 'invalid' };
  return { kind: 'target', serverKey: keys[0], configId: configs[0] };
}

/** Resolve only an authorized exact configuration; an absent custom connection is stale. */
export function resolveAccountMcpNavigation(
  target: Extract<AccountMcpNavigationRequest, { kind: 'target' }>,
  connections: readonly AccountMcpConnection[],
  catalog: readonly CuratedMcpServerEntry[],
): RemoteControlMcpPanelServer | null {
  const matches = connections.filter(
    (entry) =>
      entry.serverKey === target.serverKey &&
      entry.configId === target.configId,
  );
  if (matches.length > 1) return null;
  const connection = matches[0] ?? null;
  const curated =
    catalog.find((entry) => entry.key === target.serverKey) ?? null;
  if (!connection && (!curated || target.configId !== 'default')) return null;
  return {
    key: `account:${target.serverKey}/${target.configId}`,
    name: connection?.displayName ?? curated?.name ?? target.serverKey,
    description: curated?.shortDescription ?? '',
    curated,
    connection,
    deviceCopies: [],
  };
}
