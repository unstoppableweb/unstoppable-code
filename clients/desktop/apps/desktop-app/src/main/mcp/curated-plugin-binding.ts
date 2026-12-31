import {
  accountMcpConnectionForRef,
  isCustomAccountMcpServerKey,
  legacyAccountMcpConnectionId,
  matchAccountMcpConnection,
  pinnedCuratedAccountConnections,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import {
  normalizeMcpServerFile,
  type AccountMcpConnection,
  type McpServerConfigData,
  type McpServerFile,
} from '@canopy/execution-engine/types/mcp-servers';
import { CURATED_PLUGIN_MARKETPLACE_ID } from '@canopy/execution-engine/types/plugins';
import {
  accountMcpCatalogKeyForUrl,
  isAccountMcpCatalogEndpoint,
  type CuratedMcpServerEntry,
} from '@canopy/protocol/mcp-catalog';
import {
  pluginAccountMcpConfigId,
  readMcpServerVaultSlots,
  type AccountMcpRefResolution,
  type McpServerRef,
  type McpServerVaultSlots,
} from '@canopy/protocol/mcp-servers';
import { safeReadJson } from '../lib/fs-utils';
import { declaresPluginMcpHeaders } from '@canopy/core-runtime/node/mcp-oauth/plugin-server';
import { accountMcpConnectionUnusableReason } from '../canopy-cloud/mcp-connection-usable';
import { getMcpServerFilePath } from '../lib/paths';
import {
  MCP_SERVER_VIEW_READ_CONCURRENCY,
  readMcpServerViewFromDaemon,
  type McpDeviceIndex,
} from '../lib/daemon-mcp-server-route';
import { mapWithConcurrency } from '../lib/concurrency';
import { pluginMcpCuratedKey } from './account-routing';

export const CURATED_PLUGIN_DEFAULT_CONFIG_ID = 'default';

export function curatedPluginMcpMemberKey(
  marketplaceId: string,
  rawValue: Record<string, unknown>,
): string | undefined {
  if (marketplaceId !== CURATED_PLUGIN_MARKETPLACE_ID) return undefined;
  return pluginMcpCuratedKey(rawValue);
}

const PLUGIN_MCP_TOOL_POLICY_FIELDS = [
  'enabled_tools',
  'disabled_tools',
  'default_tools_approval_mode',
  'tools',
] as const;

export interface ConnectorPluginMcpMember {
  kind: 'member';
  connectorKey: string;
  url: string;
}

export interface UncheckedConnectorPluginMcpMember {
  kind: 'catalog-unavailable';
}

export const CONNECTOR_PLUGIN_MCP_CATALOG_UNAVAILABLE =
  "the connector catalog can't be read to check the picked account.";

export function connectorPluginMcpMember(
  marketplaceId: string,
  rawValue: Record<string, unknown>,
  catalog: readonly CuratedMcpServerEntry[] | null,
): ConnectorPluginMcpMember | UncheckedConnectorPluginMcpMember | undefined {
  if (marketplaceId === CURATED_PLUGIN_MARKETPLACE_ID) return undefined;
  const { url } = rawValue;
  if (
    typeof rawValue.command === 'string' ||
    typeof url !== 'string' ||
    (rawValue.type !== undefined && rawValue.type !== 'http') ||
    rawValue.enabled === false ||
    declaresPluginMcpHeaders(rawValue) ||
    PLUGIN_MCP_TOOL_POLICY_FIELDS.some(
      (field): boolean => rawValue[field] !== undefined,
    ) ||
    pluginMcpCuratedKey(rawValue) !== undefined ||
    !isAccountMcpCatalogEndpoint(url)
  )
    return undefined;
  if (catalog === null) return { kind: 'catalog-unavailable' };
  const connectorKey = accountMcpCatalogKeyForUrl(catalog, url);
  return connectorKey === undefined
    ? undefined
    : { kind: 'member', connectorKey, url };
}

export function connectorPluginMcpMayBePicked(
  directRefs: readonly McpServerRef[],
  connectorKey: string,
): boolean {
  return directRefs.some(
    (ref): boolean =>
      ref.serverId === connectorKey ||
      legacyAccountMcpConnectionId(ref.serverId) !== undefined,
  );
}

async function namesDeviceMcpServer(
  ref: McpServerRef,
  signal: AbortSignal,
): Promise<boolean> {
  if (
    legacyAccountMcpConnectionId(ref.serverId) !== undefined ||
    isCustomAccountMcpServerKey(ref.serverId)
  )
    return false;
  return (
    (await readMcpServerViewFromDaemon(ref.serverId, { signal })).kind ===
    'found'
  );
}

export async function cloudAccountMcpRefs(
  refs: readonly McpServerRef[],
  known?: ReadonlyMap<string, boolean>,
): Promise<McpServerRef[]> {
  const unread = new Map<string, McpServerRef>();
  for (const ref of refs)
    if (known?.has(ref.serverId) !== true && !unread.has(ref.serverId))
      unread.set(ref.serverId, ref);
  const batch = new AbortController();
  const read = new Map(
    (
      await mapWithConcurrency(
        Array.from(unread.values()),
        MCP_SERVER_VIEW_READ_CONCURRENCY,
        async (ref): Promise<[string, boolean] | null> => {
          if (batch.signal.aborted) return null;
          try {
            return [
              ref.serverId,
              await namesDeviceMcpServer(ref, batch.signal),
            ];
          } catch (error) {
            batch.abort();
            throw error;
          }
        },
      )
    ).filter((entry): entry is [string, boolean] => entry !== null),
  );
  return refs.filter(
    (ref): boolean =>
      (known?.has(ref.serverId) === true
        ? known.get(ref.serverId)
        : read.get(ref.serverId)) !== true,
  );
}

const CONNECTOR_PLUGIN_MCP_LEGACY_REF_GONE =
  "a picked account can't be found, so the plugin's account can't be checked.";

function urlHostname(url: string): string | undefined {
  try {
    return new URL(url).hostname;
  } catch {
    return undefined;
  }
}

export type ConnectorPluginMcpAccountChoice =
  | { kind: 'own' }
  | { kind: 'bind'; connection: AccountMcpConnection }
  | {
      kind: 'skip';
      reason: string;
      connection?: AccountMcpConnection;
    };

export const CONNECTOR_PLUGIN_MCP_OTHER_HOST =
  "the picked account's server isn't the one the plugin declares.";

export function connectorPluginMcpAccountChoice(
  connections: readonly AccountMcpConnection[] | null,
  member: ConnectorPluginMcpMember,
  directRefs: readonly McpServerRef[],
  resolution: AccountMcpRefResolution = 'attended',
): ConnectorPluginMcpAccountChoice {
  if (!connectorPluginMcpMayBePicked(directRefs, member.connectorKey))
    return { kind: 'own' };
  if (connections === null)
    return { kind: 'skip', reason: CURATED_PLUGIN_MCP_LIST_UNAVAILABLE };
  const picked = new Map<string, AccountMcpConnection>();
  for (const ref of directRefs) {
    const legacy = legacyAccountMcpConnectionId(ref.serverId) !== undefined;
    if (!legacy && ref.serverId !== member.connectorKey) continue;
    const resolved = accountMcpConnectionForRef(ref, connections, resolution);
    if (resolved === undefined)
      return {
        kind: 'skip',
        reason: legacy
          ? CONNECTOR_PLUGIN_MCP_LEGACY_REF_GONE
          : CURATED_PLUGIN_MCP_AMBIGUOUS,
      };
    if (
      resolved.kind === 'CURATED' &&
      resolved.serverKey === member.connectorKey
    )
      picked.set(resolved.id, resolved);
  }
  if (picked.size === 0) return { kind: 'own' };
  const [connection] = picked.values();
  if (picked.size > 1 || connection === undefined)
    return { kind: 'skip', reason: CURATED_PLUGIN_MCP_AMBIGUOUS };
  const unusable = accountMcpConnectionUnusableReason(connection);
  if (unusable !== null) return { kind: 'skip', reason: unusable, connection };
  const declaredHost = urlHostname(member.url);
  return declaredHost !== undefined &&
    connection.upstreamHost?.toLowerCase() === declaredHost
    ? { kind: 'bind', connection }
    : { kind: 'skip', reason: CONNECTOR_PLUGIN_MCP_OTHER_HOST, connection };
}

export type CuratedAccountMcpLookup =
  | { kind: 'connection'; connection: AccountMcpConnection }
  | { kind: 'none' }
  | { kind: 'ambiguous' };

export interface CuratedAccountMcpLookupOptions {
  resolution?: AccountMcpRefResolution;
  directRefs?: readonly McpServerRef[];
}

export function findCuratedAccountMcpConnection(
  connections: readonly AccountMcpConnection[],
  curatedKey: string,
  options: CuratedAccountMcpLookupOptions = {},
): CuratedAccountMcpLookup {
  const curated = connections.filter(
    (row) => row.kind === 'CURATED' && row.serverKey === curatedKey,
  );
  const pins = pinnedCuratedAccountConnections(
    options.directRefs ?? [],
    curated,
    curatedKey,
  );
  if (pins.length > 0)
    return pins.length === 1 && pins[0]
      ? { kind: 'connection', connection: pins[0] }
      : { kind: 'ambiguous' };
  const configId = pluginAccountMcpConfigId(
    options.directRefs ?? [],
    curatedKey,
    curated,
  );
  const connection = matchAccountMcpConnection(connections, {
    curatedKey,
    ...(configId === undefined ? {} : { configId }),
    resolution: options.resolution ?? 'attended',
  });
  if (connection) return { kind: 'connection', connection };
  return connections.some(
    (row): boolean => row.kind === 'CURATED' && row.serverKey === curatedKey,
  )
    ? { kind: 'ambiguous' }
    : { kind: 'none' };
}

export const CURATED_PLUGIN_MCP_LIST_UNAVAILABLE =
  'the account connection list could not be read.';
export const CURATED_PLUGIN_MCP_AMBIGUOUS =
  'Account MCP connection missing or ambiguous.';

export interface CuratedDeviceMcpServer {
  serverId: string;
  serverFile: McpServerFile;
  config: McpServerConfigData;
  vaultSlots: McpServerVaultSlots;
}

async function readCuratedDeviceServerIds(
  curatedKey: string,
  deviceIndex: McpDeviceIndex,
): Promise<string[]> {
  const { index } = await deviceIndex();
  return index.servers
    .filter((entry): boolean => entry.curatedKey === curatedKey)
    .map((entry): string => entry.id);
}

export async function findCuratedDeviceMcpServer(
  curatedKey: string,
  deviceIndex: McpDeviceIndex,
): Promise<CuratedDeviceMcpServer | undefined> {
  for (const serverId of await readCuratedDeviceServerIds(
    curatedKey,
    deviceIndex,
  )) {
    let serverFile: McpServerFile;
    let vaultSlots: McpServerVaultSlots;
    try {
      const parsed = safeReadJson<unknown>(getMcpServerFilePath(serverId));
      serverFile = normalizeMcpServerFile(parsed, serverId);
      vaultSlots = readMcpServerVaultSlots(parsed);
    } catch {
      continue;
    }
    const definition = serverFile.server.definition;
    if (definition.type !== 'http' || definition.curated?.key !== curatedKey)
      continue;
    const enabled = serverFile.server.configs.filter(
      (config): boolean => config.enabled,
    );
    const config =
      enabled.find(
        (candidate): boolean =>
          candidate.id === CURATED_PLUGIN_DEFAULT_CONFIG_ID,
      ) ?? enabled[0];
    if (config) return { serverId, serverFile, config, vaultSlots };
  }
  return undefined;
}
