import type { CoreWorkspaceHomeEnvironmentDiscovery } from '@canopy/protocol/canopy-core';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { readDaemonMcpServersIndex } from '@canopy/core-runtime/node/catalog/plugin-read-storage';

export interface SelectedMcpServerRef {
  readonly serverId: string;
  readonly configId: string;
}

export const ADVISOR_MCP_SERVER_UNAVAILABLE_MESSAGE =
  "Not checked: the app's background service can't check connected-account servers or servers that use saved credentials yet.";

export function isAdvisorDiscoveryScope(workspaceId: string): boolean {
  return workspaceId === APP_ADVISOR_PROJECT_ID;
}

async function readServerNames(
  dataRoot: string,
): Promise<ReadonlyMap<string, string>> {
  try {
    const { rows } = await readDaemonMcpServersIndex(dataRoot);
    return new Map(rows.map((row) => [row.serverId, row.serverName]));
  } catch {
    return new Map();
  }
}

export async function withSelectedMcpServersUnavailable(
  discovery: CoreWorkspaceHomeEnvironmentDiscovery,
  refs: readonly SelectedMcpServerRef[],
  dataRoot: string,
): Promise<CoreWorkspaceHomeEnvironmentDiscovery> {
  if (refs.length === 0) return discovery;
  const names = await readServerNames(dataRoot);
  const reported = new Set(discovery.mcpServers.map(({ name }) => name));
  const added: CoreWorkspaceHomeEnvironmentDiscovery['mcpServers'] = [];
  for (const { serverId } of refs) {
    const name = names.get(serverId) ?? serverId;
    if (reported.has(name)) continue;
    reported.add(name);
    added.push({
      name,
      status: 'failed',
      error: ADVISOR_MCP_SERVER_UNAVAILABLE_MESSAGE,
    });
  }
  return added.length === 0
    ? discovery
    : { ...discovery, mcpServers: [...discovery.mcpServers, ...added] };
}
