import {
  resolveAccountMcpRef,
  resolvePluginAccountMcpServer,
} from '@canopy/protocol/mcp-servers';
import type { McpConnectionKind } from '../../../generated/client';

/**
 * The fields the default-account rule reads from a stored connection row.
 * `id` is the row's stable identity (the external id on public rows).
 */
export interface DefaultRuleRow {
  readonly id: string;
  readonly kind: McpConnectionKind;
  readonly serverKey: string;
  readonly configId: string;
  readonly isDefault: boolean;
  readonly createdAt: Date;
}

/**
 * The ids of each server key's default account among one person's rows
 * (CAN-6226): the flagged row, else the `default` config, else the oldest row
 * (ties broken by id). A row that a flag write left doubled resolves to the
 * oldest flagged one. Desktop-served rows are never accounts a person picks
 * between, so they take no part.
 */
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

/** A stored connection as the pre-turn check sees it. */
export interface DefaultMoveRow {
  readonly id: string;
  readonly kind: McpConnectionKind;
  readonly serverKey: string;
  readonly configId: string;
  readonly status: string;
  readonly enabled: boolean;
  readonly isDefault: boolean;
}

/** One MCP server a selection uses, and how (directly or through a plugin). */
export interface DefaultMoveServer {
  readonly serverId: string;
  readonly configId: string;
  readonly via: { readonly kind: 'direct' | 'plugin' };
}

/**
 * Whether a bundle's curated accounts no longer match the ones the selection
 * reaches now (CAN-6226), so the next turn must not act as the old binding:
 * the person moved their default, or a ref that fell back to the default has
 * an exact account again. Each ref resolves the way the bundle producer
 * resolves it (a plugin's server to the account the selection picks for it
 * directly, else the default account, CAN-6232; a direct ref through
 * {@link resolveAccountMcpRef}).
 *
 * Per curated server the selection uses, the bundle is out of date when it
 * carries an account no ref reaches any more, or lacks a usable account a ref
 * reaches while `skippedKeys` doesn't record the server as left out (the
 * producer records every server it leaves out, and other checks own those).
 * A disconnected account a ref still reaches is not counted here; the proxy
 * refuses it and other checks rebuild it out. A rebuild carries exactly the
 * usable accounts the refs reach, so it is never out of date again.
 */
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
    // An account no ref reaches any more: a former default, or a fallback
    // a ref no longer needs.
    if (
      rows.some(
        (row) => carriedConnectionIds.has(row.id) && !reached.has(row.id),
      )
    )
      return true;
    if (skippedKeys.has(key)) continue;
    // A usable account a ref reaches that the bundle lacks.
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

/** The selection fields {@link defaultMoveServers} reads. */
interface DefaultMoveSelections {
  readonly pluginRefs: readonly { marketplaceId: string; pluginName: string }[];
  readonly mcpServerRefs?: readonly { serverId: string; configId: string }[];
}

/**
 * The servers a selection reaches, by source, for {@link carriesMovedDefault}:
 * every direct ref, then every server its plugins bring, resolved on their
 * own so a direct ref with the same key and config never hides a plugin's
 * server (the bundle producer resolves the two apart too).
 */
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
