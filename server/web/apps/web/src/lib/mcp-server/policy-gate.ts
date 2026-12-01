import type {
  ConnectionPolicy,
  HostedMcpServer,
  PolicyToolCatalog,
} from '@/lib/oauth-server/contract';
import { expandPolicyTools } from '@/lib/oauth-server/connection-policy';
import { scopeClosure } from '@/lib/oauth-server/scopes';
import type { ToolDefinition, ToolServer } from './types';

export function toolServers(server: ToolServer): readonly HostedMcpServer[] {
  return typeof server === 'string' ? [server] : server;
}

export function isToolOnServer(
  tool: Pick<ToolDefinition, 'server'>,
  server: HostedMcpServer,
): boolean {
  return toolServers(tool.server).includes(server);
}

/** Host routes admitted by the connection policy and this call's open gates. */
export function usableHostKinds(
  tool: Pick<
    ToolDefinition,
    'hostSupport' | 'hostFeatureGates' | 'featureGates'
  >,
  policy: ConnectionPolicy,
  openFeatureGates: ReadonlySet<string>,
): { managed: boolean; connected: boolean } {
  const selectedManaged = policy.hosts.managed;
  const selectedConnected =
    policy.hosts.connected.mode === 'all' ||
    policy.hosts.connected.remoteIds.length > 0;
  if (tool.hostSupport === null) {
    // Host-less tools are gated by their tool-level gates in gateTool.
    return {
      managed: false,
      connected: false,
    };
  }
  const managedGates = tool.hostFeatureGates?.managed ?? [];
  const connectedGates = tool.hostFeatureGates?.connected ?? [];
  return {
    managed:
      selectedManaged &&
      tool.hostSupport.managed &&
      managedGates.every((gate) => openFeatureGates.has(gate)),
    connected:
      selectedConnected &&
      tool.hostSupport.connected &&
      connectedGates.every((gate) => openFeatureGates.has(gate)),
  };
}

/** The registry as the catalog connection-policy validation reads. */
export function policyCatalog(
  registry: readonly ToolDefinition[],
): PolicyToolCatalog {
  return registry.map((tool) => ({
    name: tool.name,
    servers: toolServers(tool.server),
    group: tool.group,
    access: tool.access,
    defaultOff: tool.markers.defaultOff,
    hostSupport:
      tool.hostSupport === null
        ? null
        : {
            managed: tool.hostSupport.managed,
            connected: tool.hostSupport.connected,
          },
  }));
}

export type ToolGate =
  | { allowed: true }
  | { allowed: false; reason: 'scope_missing'; scope: string }
  | { allowed: false; reason: 'tool_disabled' };

/**
 * Whether the current policy admits `tool` on `server`. A missing OAuth
 * scope (the policy's group tier) is distinguished from a named or
 * default-off deselection, because only the first is an OAuth challenge.
 * Feature gates are checked against the gates open for this call.
 */
export function gateTool(
  tool: ToolDefinition,
  policy: ConnectionPolicy,
  server: HostedMcpServer,
  openFeatureGates: ReadonlySet<string> = new Set(),
): ToolGate {
  if (!scopeClosure(policy.groups, server).includes(tool.requiredScope)) {
    return {
      allowed: false,
      reason: 'scope_missing',
      scope: tool.requiredScope,
    };
  }
  const selected = expandPolicyTools(policy, server, policyCatalog([tool]));
  if (!selected.includes(tool.name)) {
    return { allowed: false, reason: 'tool_disabled' };
  }
  if (tool.hostSupport === null) {
    if (!tool.featureGates.every((gate) => openFeatureGates.has(gate))) {
      return { allowed: false, reason: 'tool_disabled' };
    }
  } else {
    const hostKinds = usableHostKinds(tool, policy, openFeatureGates);
    if (!hostKinds.managed && !hostKinds.connected) {
      return { allowed: false, reason: 'tool_disabled' };
    }
  }
  return { allowed: true };
}

/** The tools `tools/list` returns, in deterministic name order. */
export function listableTools(
  registry: readonly ToolDefinition[],
  policy: ConnectionPolicy,
  server: HostedMcpServer,
  openFeatureGates: ReadonlySet<string> = new Set(),
): ToolDefinition[] {
  return registry
    .filter(
      (tool) =>
        isToolOnServer(tool, server) &&
        gateTool(tool, policy, server, openFeatureGates).allowed,
    )
    .sort((left, right) => (left.name < right.name ? -1 : 1));
}

/** The tool named `name` on `server`, or null (including the other server's tools). */
export function findServerTool(
  registry: readonly ToolDefinition[],
  server: HostedMcpServer,
  name: string,
): ToolDefinition | null {
  return (
    registry.find(
      (tool) => tool.name === name && isToolOnServer(tool, server),
    ) ?? null
  );
}
