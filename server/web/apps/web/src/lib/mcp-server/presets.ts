import { baselinePolicy } from '@/lib/oauth-server/connection-policy';
import {
  SERVER_TOOL_GROUPS,
  type ConnectionPolicy,
  type HostedMcpServer,
  type ToolAccess,
  type ToolGroup,
} from '@/lib/oauth-server/contract';
import { catalogForServer } from './catalog';

export type ConsentPreset = 'read' | 'write';

/**
 * Every group of the server at Read, or at Write where the server has a
 * write tool in that group (D19). A preset never grants a destructive tier.
 */
export function presetGroups(
  server: HostedMcpServer,
  preset: ConsentPreset,
): Partial<Record<ToolGroup, ToolAccess>> {
  const tools = catalogForServer(server);
  const groups: Partial<Record<ToolGroup, ToolAccess>> = {};
  for (const group of SERVER_TOOL_GROUPS[server]) {
    const writable = tools.some(
      (tool) => tool.group === group && tool.access === 'write',
    );
    groups[group] = preset === 'write' && writable ? 'write' : 'read';
  }
  return groups;
}

/**
 * The policy a preset stands for: the server baseline with every group set,
 * every named tool enabled and no default-off tool.
 */
export function presetPolicy(
  server: HostedMcpServer,
  preset: ConsentPreset,
): ConnectionPolicy {
  return {
    ...baselinePolicy(server),
    groups: presetGroups(server, preset),
    tools: { disabled: [], enabledDefaultOff: [] },
  };
}
