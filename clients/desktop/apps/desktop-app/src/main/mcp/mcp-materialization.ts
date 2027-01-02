import { readFile } from 'node:fs/promises';
import {
  CatalogSelectionUnavailableError,
  catalogSha256,
} from '@canopy/core-runtime/node/catalog';
import {
  mcpServerEntryId,
  type CatalogMaterializationMcpServerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  accountMcpConnectionForRef,
  isCustomAccountMcpServerKey,
  legacyAccountMcpConnectionId,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import type { AccountMcpConnection } from '@canopy/execution-engine/types/mcp-servers';
import { isStoredSecretValue } from '@canopy/execution-engine/types/stored-secrets';
import { isAccountMcpConnectionEnabled } from '@canopy/protocol/mcp-servers';
import { accountMcpIndexEntry } from '@canopy/ui-app/capability/accountMcpRows';
import { accountMcpConnectionUnusableReason } from '../canopy-cloud/mcp-connection-usable';
import type { McpServerViewRead } from '../lib/daemon-mcp-server-route';
import { getMcpServersIndexFilePath } from '../lib/paths';
import {
  classifyIndexDocument,
  McpConfigStateError,
  readDocument,
  requireMutableState,
} from './config-repository-format';
import { MCP_OAUTH_CLIENT_SECRET_SLOT } from './server-secret-view';

export interface DescribedMcpServer {
  readonly descriptor: CatalogMaterializationMcpServerDescriptor;
  readonly displayName: string;
  readonly enabled: boolean;
  readonly pinned: Readonly<Record<string, unknown>>;
  readonly unusableReason?: string;
}

export class AccountMcpConnectionsUnavailableError extends Error {
  constructor() {
    super('Account MCP connections could not be read.');
    this.name = 'AccountMcpConnectionsUnavailableError';
  }
}

export function mcpServerConfigRevision(input: {
  binding: 'device' | 'account';
  index: Readonly<Record<string, unknown>>;
  server: Readonly<Record<string, unknown>> | null;
  connection?: Readonly<Record<string, unknown>>;
}): string {
  return catalogSha256({
    version: 1,
    binding: input.binding,
    index: input.index,
    server: input.server,
    ...(input.connection !== undefined ? { connection: input.connection } : {}),
  });
}

function savedAccountConnectionRevision(
  connection: Pick<AccountMcpConnection, 'id' | 'routeId' | 'enabledTools'>,
): Readonly<Record<string, unknown>> {
  return {
    id: connection.id,
    routeId: connection.routeId,
    enabledTools: connection.enabledTools,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mapStoredSecrets(
  value: unknown,
  map: (ref: string) => unknown,
  path: readonly string[] = [],
): unknown {
  if (isStoredSecretValue(value))
    return path.join('/') === MCP_OAUTH_CLIENT_SECRET_SLOT
      ? value
      : map(value.ref);
  if (Array.isArray(value))
    return value.map((item, index) =>
      mapStoredSecrets(item, map, [...path, String(index)]),
    );
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      mapStoredSecrets(item, map, [...path, key]),
    ]),
  );
}

function describeAccountMcpConnection(
  ref: { serverId: string; configId: string },
  connection: AccountMcpConnection,
): DescribedMcpServer {
  const entry = accountMcpIndexEntry(connection);
  const index = {
    ...entry,
    configs: entry.configs.filter((config) => config.id === ref.configId),
  };
  const enabled = isAccountMcpConnectionEnabled(connection);
  const unusableReason = enabled
    ? accountMcpConnectionUnusableReason(connection)
    : null;
  return {
    descriptor: {
      kind: 'mcp_server',
      entryId: mcpServerEntryId(ref),
      serverId: ref.serverId,
      configId: ref.configId,
      transport: 'http',
      binding: 'account',
      configRevision: mcpServerConfigRevision({
        binding: 'account',
        index,
        server: null,
      }),
      secretRefs: [],
    },
    displayName: connection.displayName,
    enabled,
    pinned: { binding: 'account', index, server: null },
    ...(unusableReason === null ? {} : { unusableReason }),
  };
}

export async function describeMcpServerForMaterialization(ref: {
  serverId: string;
  configId: string;
}): Promise<DescribedMcpServer | null> {
  const read = (path: string): Promise<string> => readFile(path, 'utf8');
  const readServerView = async (serverId: string): Promise<McpServerViewRead> =>
    (
      await import('../lib/daemon-mcp-server-route')
    ).readMcpServerViewFromDaemon(serverId);
  const loadAccountConnections = async (): Promise<
    AccountMcpConnection[] | null
  > => {
    const catalog = await import('./account-catalog');
    return catalog.accountMcpConnectionsAvailable()
      ? catalog.loadAccountMcpRefConnections()
      : [];
  };
  const fromAccount = async (): Promise<DescribedMcpServer | null> => {
    const connections = await loadAccountConnections();
    if (connections === null) throw new AccountMcpConnectionsUnavailableError();
    const connection = accountMcpConnectionForRef(ref, connections);
    return connection === undefined
      ? null
      : describeAccountMcpConnection(ref, connection);
  };
  if (
    legacyAccountMcpConnectionId(ref.serverId) !== undefined ||
    isCustomAccountMcpServerKey(ref.serverId)
  )
    return fromAccount();
  const indexDocument = requireMutableState(
    'index',
    classifyIndexDocument(
      await readDocument(() => read(getMcpServersIndexFilePath())),
    ),
  );
  const entry = indexDocument?.index.servers.find(
    (candidate) => candidate.id === ref.serverId,
  );
  if (entry === undefined) return fromAccount();
  const summary = entry.configs.find((config) => config.id === ref.configId);
  if (summary === undefined) return null;
  const binding = entry.scope === 'account' ? 'account' : 'device';
  const index = { ...entry, configs: [summary] };
  let server: Readonly<Record<string, unknown>> | null = null;
  let type = entry.type;
  let connectionRevision: Readonly<Record<string, unknown>> | undefined;
  if (binding === 'account') {
    const connections = await loadAccountConnections();
    if (connections === null) throw new AccountMcpConnectionsUnavailableError();
    const savedConnectionId =
      typeof entry.accountConnectionId === 'string' &&
      entry.accountConnectionId.length > 0
        ? entry.accountConnectionId
        : undefined;
    const connection =
      savedConnectionId !== undefined
        ? connections.find((candidate) => candidate.id === savedConnectionId)
        : accountMcpConnectionForRef(ref, connections);
    if (connection === undefined) return null;
    connectionRevision = savedAccountConnectionRevision(connection);
  }
  if (binding === 'device') {
    let view: McpServerViewRead;
    try {
      view = await readServerView(ref.serverId);
    } catch (error) {
      throw new CatalogSelectionUnavailableError(error);
    }
    if (view.kind === 'unreadable')
      throw new McpConfigStateError('server', 'unreadable', 'daemon view');
    const projected = view.kind === 'found' ? view.file.server : undefined;
    if (projected !== undefined) {
      if (projected.definition.id !== ref.serverId)
        throw new McpConfigStateError(
          'server',
          'malformed',
          'identity mismatch',
        );
      const configIds = projected.configs.map((config) => config.id);
      if (new Set(configIds).size !== configIds.length)
        throw new McpConfigStateError(
          'server',
          'malformed',
          'duplicate config ids',
        );
    }
    const config = projected?.configs.find(
      (candidate) => candidate.id === ref.configId,
    );
    if (projected === undefined || config === undefined) return null;
    server = { definition: projected.definition, config };
    type = projected.definition.type;
  }
  const secretRefs = new Set<string>();
  mapStoredSecrets(server, (secretRef) => secretRefs.add(secretRef));
  return {
    descriptor: {
      kind: 'mcp_server',
      entryId: mcpServerEntryId(ref),
      serverId: ref.serverId,
      configId: ref.configId,
      transport: type === 'command' ? 'stdio' : 'http',
      binding,
      configRevision: mcpServerConfigRevision({
        binding,
        index,
        server,
        ...(connectionRevision !== undefined
          ? { connection: connectionRevision }
          : {}),
      }),
      secretRefs: [...secretRefs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    },
    displayName: entry.name,
    enabled: summary.enabled,
    pinned: { binding, index, server },
  };
}
