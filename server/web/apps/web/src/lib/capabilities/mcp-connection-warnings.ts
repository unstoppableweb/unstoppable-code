import { curatedMcpDesktopOnly } from '@canopy/protocol/mcp-catalog';
import {
  resolveAccountMcpRef,
  resolvePluginAccountMcpServer,
} from '@canopy/protocol/mcp-servers';
import type { RemoteControlChatTabPluginSelections } from '@canopy/protocol/remote-control/shell';
import { isGuestPrincipal } from '@/lib/canopy-api-auth';
import { listActiveCuratedServers } from '@/lib/curated-mcp/catalog-service';
import { isMcpAccountConnectionsEnabled } from '@/lib/feature-flags/mcp-account-connections';
import { listConnections } from '@/lib/mcp-connections/service';
import type { CapabilityCallerContext } from './capability-bundle-producer';
import { resolveSelectionMcpServers } from './selected-mcp-servers';
import { defaultMoveServers } from '@/lib/mcp-connections/default-instance';

/**
 * A selected MCP server the chat cannot use yet: its account connection is
 * missing, disconnected, pending, or needs reconnecting. The bundle producer
 * skips such servers with a text warning; this structured form lets a client
 * name the server and point at connecting it.
 */
export interface McpNotConnectedWarning {
  readonly code: 'mcp_not_connected';
  readonly serverId: string;
  readonly displayName: string;
}

/**
 * The MCP servers the selection uses that are not connected on the caller's
 * account, once per server and config, in the resolver's order: direct
 * selections, then those a selected curated plugin brings (REG-3030). Behind
 * the account-connections flag, like the proxied routes the producer builds.
 * Servers the catalog no longer has, custom refs with no connection, and
 * desktop-only servers are left to the producer's own warnings.
 */
export async function mcpConnectionWarnings(
  selections: RemoteControlChatTabPluginSelections,
  ctx: CapabilityCallerContext,
): Promise<McpNotConnectedWarning[]> {
  if (
    ((selections.mcpServerRefs ?? []).length === 0 &&
      selections.pluginRefs.length === 0) ||
    isGuestPrincipal(ctx.user)
  )
    return [];
  if (!(await isMcpAccountConnectionsEnabled(ctx.user))) return [];
  // Direct refs and the servers plugins bring resolve apart, as the bundle
  // producer resolves them (CAN-6226): a direct `X/default` ref and a plugin
  // that brings `X` may reach different accounts, so neither hides the other.
  const refs = await defaultMoveServers(selections, (pluginOnly) =>
    resolveSelectionMcpServers(
      { pluginRefs: [...pluginOnly.pluginRefs], mcpServerRefs: [] },
      ctx.brandExternalId,
    ),
  );
  if (refs.length === 0) return [];
  const connections = await listConnections(ctx.user);
  const curated = refs.some((ref) => !ref.serverId.startsWith('custom:'))
    ? await listActiveCuratedServers(ctx.brandExternalId)
    : [];
  const warnings: McpNotConnectedWarning[] = [];
  for (const ref of refs) {
    const custom = ref.serverId.startsWith('custom:');
    // The account the bundle would reach (CAN-6226): a curated server a
    // plugin brings reaches the account the selection picks for it, else the
    // default account (CAN-6232); a direct ref its own, or the default when
    // none carries its config id.
    const rows = connections.filter(
      (row) => row.kind === (custom ? 'CUSTOM' : 'CURATED'),
    );
    const connection =
      !custom && ref.via.kind === 'plugin'
        ? resolvePluginAccountMcpServer(
            rows,
            ref.serverId,
            selections.mcpServerRefs ?? [],
          )
        : resolveAccountMcpRef(rows, ref);
    // Signing in fixes neither a usable connection nor one the user turned off.
    if (connection?.status === 'CONNECTED' || connection?.enabled === false)
      continue;
    // Once per server: a direct ref and a plugin may both reach it.
    if (warnings.some((warning) => warning.serverId === ref.serverId)) continue;
    if (custom) {
      if (connection)
        warnings.push({
          code: 'mcp_not_connected',
          serverId: ref.serverId,
          displayName: connection.displayName,
        });
      continue;
    }
    const entry = curated.find((server) => server.key === ref.serverId);
    if (!entry || curatedMcpDesktopOnly(entry)) continue;
    warnings.push({
      code: 'mcp_not_connected',
      serverId: ref.serverId,
      displayName: entry.name,
    });
  }
  return warnings;
}
