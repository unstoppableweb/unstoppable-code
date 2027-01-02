import type {
  RemoteControlMcpConnectionMetadata,
  RemoteControlPluginCatalogUnifiedEntry,
} from './index';

export type RemoteControlCatalogEntryBlocker =
  | 'desktop_only'
  | 'mcp_only_plugin'
  | 'unavailable';

export function remoteControlCatalogEntryBlocker(
  entry: Pick<
    RemoteControlPluginCatalogUnifiedEntry,
    'kind' | 'state' | 'connectionState' | 'cloudCapabilities'
  >,
): RemoteControlCatalogEntryBlocker | null {
  if (!remoteControlCatalogMcpServerConnectable(entry)) return 'desktop_only';
  if (entry.kind === 'plugin' && entry.cloudCapabilities.mcpOnly)
    return 'mcp_only_plugin';
  if (entry.state !== 'available') return 'unavailable';
  return null;
}

export function remoteControlCatalogMcpServerConnectable(
  server: Pick<RemoteControlMcpConnectionMetadata, 'connectionState'>,
): boolean {
  return server.connectionState !== 'desktop_only';
}
