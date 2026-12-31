import { curatedMcpDesktopOnly } from '@canopy/protocol/mcp-catalog';
import {
  resolveAccountMcpRef,
  resolvePluginAccountMcpServer,
} from '@canopy/protocol/mcp-servers';
import type { RemoteControlChatTabPluginSelections } from '@canopy/protocol/remote-control/shell';
import { isGuestPrincipal } from '@/lib/canopy-api-auth';
import { listActiveCuratedServers } from '@/lib/curated-mcp/catalog-service';
import { listConnections } from '@/lib/mcp-connections/service';
import type { CapabilityCallerContext } from './capability-bundle-producer';
import { resolveSelectionMcpServers } from './selected-mcp-servers';
import { defaultMoveServers } from '@/lib/mcp-connections/default-instance';

export interface McpNotConnectedWarning {
  readonly code: 'mcp_not_connected';
  readonly serverId: string;
  readonly displayName: string;
}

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
    if (connection?.status === 'CONNECTED' || connection?.enabled === false)
      continue;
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
