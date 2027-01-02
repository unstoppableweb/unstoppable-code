import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';
import type {
  DetectedMcpServerInfo,
  McpServerIndexEntry,
} from '@canopy/execution-engine/types/mcp-servers';
import type {
  InstalledItemSnapshotEntry,
  InstalledItemStatus,
} from '@canopy/protocol/installed-items';
import {
  aggregateInstalledItemStatus,
  INSTALLED_ITEM_MARKETPLACE_OWNED_REASON,
} from '@canopy/protocol/installed-items';
import { MCP_INSTALL_HARNESSES } from '@canopy/protocol/mcp-servers';
import type {
  HarnessCompatibilityHarness,
  PluginInfo,
} from '@canopy/protocol/plugins';
import {
  PLUGIN_HARNESSES,
  pluginHarnessRows,
} from '@canopy/plugin-interop/harness-support';
import type { InstalledItemSnapshotState } from '@canopy/ui-shared';
import {
  mcpAuthConnectLabel,
  mcpRequirementUnknown,
} from '@canopy/ui-shared/lib/mcp-card-display';

export type AgentAccess =
  | { readonly kind: 'unread' }
  | { readonly kind: 'unknown'; readonly server: DetectedMcpServerInfo | null }
  | { readonly kind: 'missing' }
  | { readonly kind: 'off'; readonly server: DetectedMcpServerInfo | null }
  | { readonly kind: 'sign-in'; readonly server: DetectedMcpServerInfo }
  | {
      readonly kind: 'partial';
      readonly harnesses: readonly HarnessCompatibilityHarness[];
      readonly uncovered: readonly HarnessCompatibilityHarness[];
      readonly next: DetectedMcpServerInfo | null;
    }
  | {
      readonly kind: 'connected';
      readonly servers: readonly [
        DetectedMcpServerInfo,
        ...DetectedMcpServerInfo[],
      ];
      readonly harnesses: readonly HarnessCompatibilityHarness[];
    };

export type PluginHarnessSupport = (
  server: DetectedMcpServerInfo,
) => readonly HarnessCompatibilityHarness[] | null;

export interface AgentAccessHarnesses {
  readonly inUse: readonly HarnessCompatibilityHarness[];
  readonly pluginSupport: PluginHarnessSupport;
}

export interface IssueTrackerMcpServer {
  readonly label: string;
  readonly curatedKey: string;
  readonly names: ReadonlySet<string>;
  readonly starterPrompt: string;
  readonly settingsSection: 'linear' | 'jira';
}

export const LINEAR_MCP_SERVER: IssueTrackerMcpServer = {
  label: 'Linear',
  curatedKey: 'linear',
  names: new Set(['linear', 'linearapp', 'linearmcp']),
  starterPrompt: 'List my Linear issues',
  settingsSection: 'linear',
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
  starterPrompt: 'List my Jira tickets',
  settingsSection: 'jira',
};

const ISSUE_TRACKER_MCP_SERVERS = [LINEAR_MCP_SERVER, ATLASSIAN_MCP_SERVER];

export function issueTrackerMcpServer(
  curatedKey: string,
): IssueTrackerMcpServer | undefined {
  return ISSUE_TRACKER_MCP_SERVERS.find((mcp) => mcp.curatedKey === curatedKey);
}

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
    entry.target.kind === 'plugin' &&
    isNamed(mcp, entry.target.pluginName) &&
    (entry.removable ||
      entry.reason !== INSTALLED_ITEM_MARKETPLACE_OWNED_REASON)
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

type SignIn = 'done' | 'needed' | 'unverified';

function signIn(server: DetectedMcpServerInfo): SignIn {
  if (
    mcpAuthConnectLabel(server.authStatus, server.canRefresh) !== undefined ||
    mcpRequirementUnknown(server)
  )
    return 'needed';
  return server.httpAuthHandler === 'provider' &&
    server.authStatus === 'not_configured'
    ? 'unverified'
    : 'done';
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

export function pluginSupportedHarnesses(
  plugin: PluginInfo,
): readonly HarnessCompatibilityHarness[] {
  const supported = new Set<string>(
    pluginHarnessRows({
      providerSupport: plugin.providerSupport,
      codexCompatDisabled: plugin.codexCompatDisabled,
      facets: plugin.facets,
      installed: false,
      harnesses: PLUGIN_HARNESSES,
    })
      .filter((row) => row.installation !== 'Not supported')
      .map((row) => row.id),
  );
  return MCP_INSTALL_HARNESSES.filter((harness) => supported.has(harness));
}

export function agentAccess(
  mcp: IssueTrackerMcpServer,
  servers: readonly DetectedMcpServerInfo[] | null,
  snapshot: InstalledItemSnapshotState,
  { inUse, pluginSupport }: AgentAccessHarnesses,
): AgentAccess {
  if (servers === null) return { kind: 'unread' };
  const supportOf = (
    server: DetectedMcpServerInfo,
  ): readonly HarnessCompatibilityHarness[] | null =>
    server.source === 'plugin' ? pluginSupport(server) : MCP_INSTALL_HARNESSES;
  const coversEveryHarness = (server: DetectedMcpServerInfo): boolean => {
    const support = supportOf(server);
    return support === null || inUse.every((id) => support.includes(id));
  };
  const matching = servers.filter((server) => isDetectedServer(mcp, server));
  const on = matching.filter(
    (server) => server.enabled && !pluginTurnedOff(server, snapshot),
  );
  const signedIn = on.filter((server) => signIn(server) === 'done');
  const known = signedIn.filter((server) => supportOf(server) !== null);
  const covered = new Set(known.flatMap((server) => supportOf(server) ?? []));
  const uncovered = inUse.filter((harness) => !covered.has(harness));
  const harnesses = MCP_INSTALL_HARNESSES.filter((id) => covered.has(id));
  const forEveryHarness = known.find(coversEveryHarness);
  const [first, ...others] = forEveryHarness ? [forEveryHarness] : known;
  if (first && harnesses.length > 0 && uncovered.length === 0)
    return { kind: 'connected', servers: [first, ...others], harnesses };
  const needsSignIn = on.find(
    (server) => signIn(server) === 'needed' && coversEveryHarness(server),
  );
  if (harnesses.length > 0)
    return {
      kind: 'partial',
      harnesses,
      uncovered,
      next: needsSignIn ?? null,
    };
  if (needsSignIn) return { kind: 'sign-in', server: needsSignIn };
  const unverified = on.find(
    (server) => signIn(server) === 'unverified' || supportOf(server) === null,
  );
  if (unverified) return { kind: 'unknown', server: unverified };
  const off = matching.find(
    (server) => !on.includes(server) && coversEveryHarness(server),
  );
  if (off) return { kind: 'off', server: off };
  if (matching.length > 0) return { kind: 'missing' };
  if (snapshot.kind !== 'ready') return { kind: 'unread' };
  const pluginStatuses = snapshot.snapshot.items
    .filter((entry) => isPluginEntry(mcp, entry))
    .map((entry) => entry.status)
    .filter((status): status is InstalledItemStatus => status !== null);
  const pluginStatus = aggregateInstalledItemStatus(pluginStatuses);
  if (pluginStatus === null) return { kind: 'missing' };
  return pluginStatus === 'disabled'
    ? { kind: 'off', server: null }
    : { kind: 'unknown', server: null };
}
