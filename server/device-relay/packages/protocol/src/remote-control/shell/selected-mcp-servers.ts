import type {
  RemoteControlChatTabPluginSelections,
  RemoteControlPluginCatalogUnifiedEntry,
} from './index';

export type SelectedMcpServerVia =
  | { readonly kind: 'direct' }
  | {
      readonly kind: 'plugin';
      readonly marketplaceId: string;
      readonly pluginName: string;
      readonly pluginDisplayName: string;
    };

export interface SelectedMcpServer {
  readonly serverId: string;
  readonly configId: string;
  readonly via: SelectedMcpServerVia;
}

export type SelectedMcpServerCatalogEntry = Pick<
  RemoteControlPluginCatalogUnifiedEntry,
  'name' | 'selectionRef' | 'mcpServerRefs'
>;

export interface SelectedMcpServerCatalog {
  readonly entries?: readonly SelectedMcpServerCatalogEntry[];
}

export function selectedMcpServerKey(
  server: Pick<SelectedMcpServer, 'serverId' | 'configId'>,
): string {
  return `${server.serverId}/${server.configId}`;
}

function pluginKey(marketplaceId: string, pluginName: string): string {
  return JSON.stringify([marketplaceId, pluginName]);
}

export function resolveSelectedMcpServers(
  selections:
    | Pick<RemoteControlChatTabPluginSelections, 'pluginRefs' | 'mcpServerRefs'>
    | null
    | undefined,
  catalog: SelectedMcpServerCatalog | null | undefined,
): SelectedMcpServer[] {
  if (!selections) return [];
  const resolved: SelectedMcpServer[] = [];
  const seen = new Set<string>();
  const add = (server: SelectedMcpServer): void => {
    const key = selectedMcpServerKey(server);
    if (seen.has(key)) return;
    seen.add(key);
    resolved.push(server);
  };
  for (const ref of selections.mcpServerRefs ?? [])
    add({
      serverId: ref.serverId,
      configId: ref.configId,
      via: { kind: 'direct' },
    });
  if (selections.pluginRefs.length === 0) return resolved;
  const plugins = new Map<string, SelectedMcpServerCatalogEntry>();
  for (const entry of catalog?.entries ?? []) {
    const ref = entry.selectionRef;
    if (ref.type !== 'marketplace-plugin') continue;
    const key = pluginKey(ref.marketplaceId, ref.pluginName);
    if (!plugins.has(key)) plugins.set(key, entry);
  }
  for (const ref of selections.pluginRefs) {
    const entry = plugins.get(pluginKey(ref.marketplaceId, ref.pluginName));
    for (const server of entry?.mcpServerRefs ?? [])
      add({
        serverId: server.serverId,
        configId: server.configId,
        via: {
          kind: 'plugin',
          marketplaceId: ref.marketplaceId,
          pluginName: ref.pluginName,
          pluginDisplayName: entry?.name ?? ref.pluginName,
        },
      });
  }
  return resolved;
}

export function addedSelectedMcpServers(
  previous:
    | Pick<RemoteControlChatTabPluginSelections, 'pluginRefs' | 'mcpServerRefs'>
    | null
    | undefined,
  next:
    | Pick<RemoteControlChatTabPluginSelections, 'pluginRefs' | 'mcpServerRefs'>
    | null
    | undefined,
  catalog: SelectedMcpServerCatalog | null | undefined,
): SelectedMcpServer[] {
  const before = new Set(
    resolveSelectedMcpServers(previous, catalog).map(selectedMcpServerKey),
  );
  return resolveSelectedMcpServers(next, catalog).filter(
    (server) => !before.has(selectedMcpServerKey(server)),
  );
}
