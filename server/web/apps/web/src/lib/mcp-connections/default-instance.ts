import {
  resolveAccountMcpRef,
  resolvePluginAccountMcpServer,
} from '@canopy/protocol/mcp-servers';
import type { McpConnectionKind } from '../../../generated/client';

export interface DefaultRuleRow {
  readonly id: string;
  readonly kind: McpConnectionKind;
  readonly serverKey: string;
  readonly configId: string;
  readonly isDefault: boolean;
  readonly createdAt: Date;
}

export function effectiveDefaultIds(
  rows: readonly DefaultRuleRow[],
): Set<string> {
  const byKey = new Map<string, DefaultRuleRow[]>();
  for (const row of rows) {
    if (row.kind === 'DESKTOP') continue;
    const group = byKey.get(row.serverKey);
    if (group) group.push(row);
    else byKey.set(row.serverKey, [row]);
  }
  const ids = new Set<string>();
  for (const group of byKey.values()) {
    const ordered = [...group].sort(
      (a, b) =>
        a.createdAt.getTime() - b.createdAt.getTime() ||
        a.id.localeCompare(b.id),
    );
    const chosen =
      ordered.find((row) => row.isDefault) ??
      ordered.find((row) => row.configId === 'default') ??
      ordered[0];
    if (chosen) ids.add(chosen.id);
  }
  return ids;
}

export interface DefaultMoveRow {
  readonly id: string;
  readonly kind: McpConnectionKind;
  readonly serverKey: string;
  readonly configId: string;
  readonly status: string;
  readonly enabled: boolean;
  readonly isDefault: boolean;
}

export interface DefaultMoveServer {
  readonly serverId: string;
  readonly configId: string;
  readonly via: { readonly kind: 'direct' | 'plugin' };
}

export function carriesMovedDefault(
  carriedConnectionIds: ReadonlySet<string>,
  servers: readonly DefaultMoveServer[],
  connections: readonly DefaultMoveRow[],
  skippedKeys: ReadonlySet<string> = new Set(),
): boolean {
  const curated = connections.filter((row) => row.kind === 'CURATED');
  const keys = new Set(
    servers
      .filter((server) => !server.serverId.startsWith('custom:'))
      .map((server) => server.serverId),
  );
  const direct = servers.filter((server) => server.via.kind === 'direct');
  for (const key of keys) {
    const rows = curated.filter((row) => row.serverKey === key);
    if (rows.length === 0) continue;
    const reached = new Map(
      servers
        .filter((server) => server.serverId === key)
        .flatMap((server) => {
          const row =
            server.via.kind === 'plugin'
              ? resolvePluginAccountMcpServer(rows, key, direct)
              : resolveAccountMcpRef(rows, server);
          return row ? [[row.id, row] as const] : [];
        }),
    );
    if (
      rows.some(
        (row) => carriedConnectionIds.has(row.id) && !reached.has(row.id),
      )
    )
      return true;
    if (skippedKeys.has(key)) continue;
    for (const row of reached.values())
      if (
        row.status === 'CONNECTED' &&
        row.enabled &&
        !carriedConnectionIds.has(row.id)
      )
        return true;
  }
  return false;
}

interface DefaultMoveSelections {
  readonly pluginRefs: readonly { marketplaceId: string; pluginName: string }[];
  readonly mcpServerRefs?: readonly { serverId: string; configId: string }[];
}

export async function defaultMoveServers(
  selections: DefaultMoveSelections,
  pluginServers: (
    pluginOnly: DefaultMoveSelections,
  ) => Promise<readonly DefaultMoveServer[]>,
): Promise<DefaultMoveServer[]> {
  const direct = (selections.mcpServerRefs ?? []).map(
    (ref): DefaultMoveServer => ({
      serverId: ref.serverId,
      configId: ref.configId,
      via: { kind: 'direct' },
    }),
  );
  if (selections.pluginRefs.length === 0) return direct;
  const brought = await pluginServers({
    pluginRefs: selections.pluginRefs,
    mcpServerRefs: [],
  });
  return [
    ...direct,
    ...brought.filter((server) => server.via.kind === 'plugin'),
  ];
}
