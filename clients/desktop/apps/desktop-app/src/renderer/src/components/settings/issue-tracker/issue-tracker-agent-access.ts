import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';
import type {
  DetectedMcpServerInfo,
  McpServerIndexEntry,
} from '@canopy/execution-engine/types/mcp-servers';
import type {
  InstalledItemSnapshotEntry,
  InstalledItemStatus,
} from '@canopy/protocol/installed-items';
import { aggregateInstalledItemStatus } from '@canopy/protocol/installed-items';
import type { InstalledItemSnapshotState } from '@canopy/ui-shared';
import {
  mcpAuthConnectLabel,
  mcpRequirementUnknown,
} from '@canopy/ui-shared/lib/mcp-card-display';

export type AgentAccess =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'missing' }
  | { readonly kind: 'off'; readonly server: DetectedMcpServerInfo | null }
  | { readonly kind: 'sign-in'; readonly server: DetectedMcpServerInfo }
  | { readonly kind: 'connected'; readonly server: DetectedMcpServerInfo };

export interface IssueTrackerMcpServer {
  readonly label: string;
  readonly curatedKey: string;
  readonly names: ReadonlySet<string>;
}

export const LINEAR_MCP_SERVER: IssueTrackerMcpServer = {
  label: 'Linear',
  curatedKey: 'linear',
  names: new Set(['linear', 'linearapp', 'linearmcp']),
};

export const ATLASSIAN_MCP_SERVER: IssueTrackerMcpServer = {
  label: 'Atlassian',
  curatedKey: 'atlassian',
  names: new Set([
    'atlassian',
    'atlassianmcp',
    'atlassianrovo',
    'atlassianrovomcp',
    'atlassianmcpserver',
    'atlassianrovomcpserver',
  ]),
};

function normalized(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function isNamed(
  mcp: IssueTrackerMcpServer,
  ...names: readonly (string | undefined)[]
): boolean {
  return names.some(
    (name) => name !== undefined && mcp.names.has(normalized(name)),
  );
}

function isIndexEntry(
  mcp: IssueTrackerMcpServer,
  entry: McpServerIndexEntry,
): boolean {
  return entry.curatedKey === mcp.curatedKey || isNamed(mcp, entry.name);
}

function isDetectedServer(
  mcp: IssueTrackerMcpServer,
  server: DetectedMcpServerInfo,
): boolean {
  return (
    server.curatedKey === mcp.curatedKey ||
    isNamed(mcp, server.serverName, server.displayName)
  );
}

function isPluginEntry(
  mcp: IssueTrackerMcpServer,
  entry: InstalledItemSnapshotEntry,
): boolean {
  return (
    entry.target.kind === 'plugin' && isNamed(mcp, entry.target.pluginName)
  );
}

export function agentAccessSelections(
  mcp: IssueTrackerMcpServer,
  index: readonly McpServerIndexEntry[],
  snapshot: InstalledItemSnapshotState,
): ChatTabPluginSelections {
  const ids = new Set(
    index.filter((entry) => isIndexEntry(mcp, entry)).map((entry) => entry.id),
  );
  const refs = new Map<string, { serverId: string; configId: string }>();
  const addRef = (serverId: string, configId: string): void => {
    refs.set(JSON.stringify([serverId, configId]), { serverId, configId });
  };
  for (const entry of index)
    if (ids.has(entry.id))
      for (const config of entry.configs) addRef(entry.id, config.id);
  const items = snapshot.kind === 'ready' ? snapshot.snapshot.items : [];
  for (const entry of items) {
    const ref = entry.target.kind === 'account-mcp' ? entry.selectionRef : null;
    if (ref && (ids.has(ref.serverId) || isNamed(mcp, ref.serverId)))
      addRef(ref.serverId, ref.configId);
  }
  const pluginRefs = items.flatMap((entry) =>
    entry.target.kind === 'plugin' && isPluginEntry(mcp, entry)
      ? [
          {
            marketplaceId: entry.target.marketplaceId,
            pluginName: entry.target.pluginName,
          },
        ]
      : [],
  );
  return {
    collectionIds: [],
    skillRefs: [],
    pluginRefs,
    mcpServerRefs: [...refs.values()],
  };
}

export function agentAccessReadKey(
  mcp: IssueTrackerMcpServer,
  snapshot: InstalledItemSnapshotState,
): string {
  if (snapshot.kind !== 'ready') return snapshot.kind;
  return JSON.stringify(
    snapshot.snapshot.items.flatMap((entry) =>
      entry.target.kind === 'mcp-server' ||
      entry.target.kind === 'mcp-config' ||
      entry.target.kind === 'account-mcp' ||
      isPluginEntry(mcp, entry)
        ? [[entry.target, entry.selectionRef ?? null, entry.status]]
        : [],
    ),
  );
}

function signedIn(server: DetectedMcpServerInfo): boolean {
  return (
    mcpAuthConnectLabel(server.authStatus, server.canRefresh) === undefined &&
    !mcpRequirementUnknown(server)
  );
}

function pluginTurnedOff(
  server: DetectedMcpServerInfo,
  snapshot: InstalledItemSnapshotState,
): boolean {
  if (server.source !== 'plugin' || snapshot.kind !== 'ready') return false;
  return snapshot.snapshot.items.some(
    (entry) =>
      entry.target.kind === 'plugin' &&
      entry.target.marketplaceId === server.marketplaceId &&
      normalized(entry.target.pluginName) ===
        normalized(server.pluginName ?? '') &&
      entry.status === 'disabled',
  );
}

export function agentAccess(
  mcp: IssueTrackerMcpServer,
  servers: readonly DetectedMcpServerInfo[] | null,
  snapshot: InstalledItemSnapshotState,
): AgentAccess {
  if (servers === null) return { kind: 'unknown' };
  const matching = servers.filter((server) => isDetectedServer(mcp, server));
  const on = matching.filter(
    (server) => server.enabled && !pluginTurnedOff(server, snapshot),
  );
  const connected = on.find(signedIn);
  if (connected) return { kind: 'connected', server: connected };
  const [needsSignIn] = on;
  if (needsSignIn) return { kind: 'sign-in', server: needsSignIn };
  const [off] = matching;
  if (off) return { kind: 'off', server: off };
  if (snapshot.kind !== 'ready') return { kind: 'unknown' };
  const pluginStatuses = snapshot.snapshot.items
    .filter((entry) => isPluginEntry(mcp, entry))
    .map((entry) => entry.status)
    .filter((status): status is InstalledItemStatus => status !== null);
  const pluginStatus = aggregateInstalledItemStatus(pluginStatuses);
  if (pluginStatus === null) return { kind: 'missing' };
  return pluginStatus === 'disabled'
    ? { kind: 'off', server: null }
    : { kind: 'unknown' };
}
