import type {
  DetectedMcpServerInfo,
  McpHttpAuthTarget,
} from '@canopy/execution-engine/types/mcp-servers';
import { mcpRequirementUnknown } from '@canopy/ui-shared/lib/mcp-card-display';

export function sameDetectedMcpTarget(
  started: DetectedMcpServerInfo,
  current: DetectedMcpServerInfo,
): boolean {
  return (
    current.key === started.key &&
    current.source === started.source &&
    current.serverId === started.serverId &&
    current.configId === started.configId &&
    current.marketplaceId === started.marketplaceId &&
    current.pluginName === started.pluginName &&
    current.pluginServerName === started.pluginServerName &&
    current.pluginProvider === started.pluginProvider &&
    current.url === started.url &&
    current.type === started.type &&
    current.httpAuthHandler === started.httpAuthHandler &&
    current.enabled === started.enabled
  );
}

export function targetForDetectedServer(
  server: DetectedMcpServerInfo,
): McpHttpAuthTarget | null {
  if (server.serverId && server.configId) {
    return {
      kind: 'standalone',
      serverId: server.serverId,
      configId: server.configId,
    };
  }
  if (server.marketplaceId && server.pluginName && server.pluginServerName) {
    return {
      kind: 'plugin',
      marketplaceId: server.marketplaceId,
      pluginName: server.pluginName,
      serverName: server.pluginServerName,
    };
  }
  return null;
}

export function isNoAuthCompletion(
  started: DetectedMcpServerInfo,
  current: DetectedMcpServerInfo,
): boolean {
  return (
    mcpRequirementUnknown(started) &&
    current.serverId !== undefined &&
    current.configId !== undefined &&
    sameDetectedMcpTarget(started, current) &&
    current.authStatus === 'not_configured' &&
    !current.canConnect &&
    current.enabled &&
    current.type === 'http' &&
    current.httpAuthHandler === 'canopy'
  );
}
