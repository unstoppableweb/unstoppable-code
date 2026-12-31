import {
  resolveSelectedMcpServers,
  selectedMcpServerKey,
  type RemoteControlChatTabPluginSelections,
  type RemoteControlPluginCatalog,
  type RemoteControlPluginCatalogMcpServer,
} from '@canopy/protocol/remote-control/shell';
import type { McpServersSectionItem } from '@canopy/ui-app';

export interface CloudMcpServerItem extends McpServersSectionItem {
  readonly serverId: string;
  readonly configId: string;
}

function status(
  server: RemoteControlPluginCatalogMcpServer,
): Pick<
  CloudMcpServerItem,
  'authStatus' | 'authStatusLabel' | 'canConnect' | 'connectActionLabel'
> {
  if (server.connectionEnabled === false)
    return {
      authStatus: 'not_configured',
      authStatusLabel: 'Turned off',
      canConnect: false,
    };
  switch (server.connectionState) {
    case 'connected':
      return {
        authStatus: 'connected',
        authStatusLabel: 'Connected',
        canConnect: false,
      };
    case 'desktop_only':
      return {
        authStatus: 'connected',
        authStatusLabel: 'On this desktop',
        canConnect: false,
      };
    case 'reauth_required':
      return {
        authStatus: 'expired',
        authStatusLabel: 'Needs login',
        canConnect: true,
        connectActionLabel: 'Log in on the web',
      };
    case 'not_connected':
      return {
        authStatus: 'not_connected',
        authStatusLabel: 'Not connected',
        canConnect: true,
        connectActionLabel: 'Connect on the web',
      };
    default:
      return {
        authStatus: 'unsupported',
        authStatusLabel: 'Status unavailable',
        canConnect: false,
      };
  }
}

export function cloudChatMcpServerItems(
  catalog: RemoteControlPluginCatalog | null,
  selections: RemoteControlChatTabPluginSelections,
  unavailable: readonly RemoteControlPluginCatalogMcpServer[] = [],
): CloudMcpServerItem[] {
  if (catalog === null) return [];
  const plugins: RemoteControlPluginCatalog = {
    ...catalog,
    mcpServers: [...catalog.mcpServers, ...unavailable],
  };
  const byKey = new Map(
    plugins.mcpServers.map((server) => [selectedMcpServerKey(server), server]),
  );
  const items: CloudMcpServerItem[] = [];
  for (const selected of resolveSelectedMcpServers(selections, plugins)) {
    const server = byKey.get(selectedMcpServerKey(selected));
    if (server === undefined) continue;
    items.push({
      key: selectedMcpServerKey(server),
      serverId: server.serverId,
      configId: server.configId,
      source: 'account',
      displayName: server.serverName,
      ...(server.configName !== server.serverName
        ? { configName: server.configName }
        : {}),
      ...(selected.via.kind === 'plugin'
        ? { viaPluginName: selected.via.pluginDisplayName }
        : {}),
      enabled: true,
      canRefresh: false,
      ...status(server),
    });
  }
  return items.sort((left, right) =>
    left.displayName.localeCompare(right.displayName),
  );
}
