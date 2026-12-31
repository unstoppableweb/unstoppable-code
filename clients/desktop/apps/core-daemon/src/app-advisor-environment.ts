import type { CoreWorkspaceHomeEnvironmentDiscovery } from '@canopy/protocol/canopy-core';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { readDaemonMcpServersIndex } from '@canopy/core-runtime/node/catalog/plugin-read-storage';

/*
 * `configuration-composer:advisor-environment` on core-daemon (CAN-9909).
 *
 * The Orchestrator's configuration composer shows the commands and MCP
 * servers its sessions would get. Provider discovery runs on core-daemon
 * (`core.workspace.worktreeEnvironment.discover`, CAN-9912), but that
 * discovery launches no standalone MCP server a selection names: an
 * account-connected server needs the account proxy's credential custody,
 * and a server whose env or headers carry credentials needs the user
 * environment vault and MCP auth custody (CAN-10372, open). Neither is
 * composed into discovery here.
 *
 * For the advisor, every selected standalone MCP server is reported as
 * unavailable, by name, with a typed reason. It is never probed with
 * partial credentials and never silently left out of the answer.
 */

/** One standalone MCP server ref an effective selection names. */
export interface SelectedMcpServerRef {
  readonly serverId: string;
  readonly configId: string;
}

/** The reason every unprobed selected server carries (`error`). */
export const ADVISOR_MCP_SERVER_UNAVAILABLE_MESSAGE =
  "Not checked: the app's background service can't check connected-account servers or servers that use saved credentials yet.";

/** True for the discovery scope this fail-closed rule covers. */
export function isAdvisorDiscoveryScope(workspaceId: string): boolean {
  return workspaceId === APP_ADVISOR_PROJECT_ID;
}

/**
 * The selected servers' display names from the local MCP index. An
 * unreadable index or an unknown server keeps the server id, so a server is
 * never dropped because its name can't be read.
 */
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

/**
 * Adds one `failed` entry, with {@link ADVISOR_MCP_SERVER_UNAVAILABLE_MESSAGE},
 * for each distinct selected server that discovery didn't already report
 * under the same name. Entries the provider reported (plugin-declared
 * servers) are kept as they are.
 */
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
