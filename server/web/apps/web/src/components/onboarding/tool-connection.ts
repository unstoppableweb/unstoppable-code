import type { CuratedMcpServerEntry } from '@canopy/protocol/mcp-catalog';
import type { AccountMcpConnection } from '@canopy/protocol/mcp-servers';
import type { RemoteControlMcpPanelServer } from '@/components/remote-control/plugins/remote-control-mcp-connection-panel';
import type { OnboardingTool } from './tool-recommendations';

/** The account half of the Marketplace the checklist can sign in against. */
export interface ToolConnectionSource {
  canConnect: boolean;
  curatedServers: readonly CuratedMcpServerEntry[];
  connections: readonly AccountMcpConnection[];
}

/**
 * The account MCP server behind a suggested tool, in the shape the
 * Marketplace's connection panel takes. Null when the account cannot hold
 * connections, or when no curated server matches: a marketplace plugin, or a
 * relayed desktop server the catalog does not know. Cloud catalog rows carry
 * the curated key as their `serverId`; the canonical plugin name is the
 * fallback for every other row.
 */
export function toolConnectionServer(
  tool: OnboardingTool,
  source: ToolConnectionSource | null,
): RemoteControlMcpPanelServer | null {
  if (!source?.canConnect) return null;
  const keys = [tool.mcpServerRef?.serverId, tool.key].filter(
    (value): value is string => typeof value === 'string',
  );
  const curated =
    keys
      .map((key) => source.curatedServers.find((server) => server.key === key))
      .find((server) => server !== undefined) ?? null;
  if (!curated) return null;
  const configId = tool.mcpServerRef?.configId;
  const connection =
    source.connections.find(
      (row) =>
        row.kind === 'CURATED' &&
        row.serverKey === curated.key &&
        (configId === undefined || row.configId === configId),
    ) ??
    source.connections.find(
      (row) => row.kind === 'CURATED' && row.serverKey === curated.key,
    ) ??
    null;
  return {
    key: `onboarding:${curated.key}`,
    name: curated.name,
    description: curated.shortDescription,
    curated,
    connection,
    deviceCopies: [],
  };
}

/** Panel servers by tool id, for the tools that can sign in from the checklist. */
export function toolConnectionServers(
  tools: readonly OnboardingTool[],
  source: ToolConnectionSource | null,
): ReadonlyMap<string, RemoteControlMcpPanelServer> {
  const servers = new Map<string, RemoteControlMcpPanelServer>();
  for (const tool of tools) {
    const server = toolConnectionServer(tool, source);
    if (server) servers.set(tool.id, server);
  }
  return servers;
}
