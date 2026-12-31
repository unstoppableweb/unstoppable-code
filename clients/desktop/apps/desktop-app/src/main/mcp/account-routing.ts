import type {
  McpServerIndexEntry,
  McpServerDefinitionData,
  McpServerConfigData,
} from '@canopy/execution-engine/types/mcp-servers';
import {
  deviceIndexOnce,
  readMcpServerIndexFromDaemon,
  type McpDeviceIndex,
  type McpServerIndexRead,
  type McpServerReadOptions,
  type McpServerIndexRoutingRow,
} from '../lib/daemon-mcp-server-route';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { resolveAccountMcpProxyTarget } from '../canopy-cloud/mcp-connections';
import type { McpHttpProxyServiceForResolver } from '../plugins/plugin-resolver';

export type McpAccountIndexFields = Pick<
  McpServerIndexEntry,
  'scope' | 'authHandler' | 'accountConnectionId'
>;

/** An account connection already looked up; `undefined` id: none bound. */
export interface McpAccountRouting {
  readonly accountConnectionId: string | undefined;
}

/**
 * One server's index row (CAN-10371): `row` with its routing fields, `none`
 * when the index has no row for it, or `unknown` when the daemon couldn't
 * classify the index and has no row to show, so a binding may exist.
 */
export type McpAccountIndexLookup =
  | { readonly kind: 'row'; readonly fields: McpAccountIndexFields }
  | { readonly kind: 'none' }
  | { readonly kind: 'unknown' };

function accountIndexFields(
  entry: Pick<McpServerIndexRoutingRow, 'scope' | 'authHandler'> & {
    readonly accountConnectionId?: string;
  },
): McpAccountIndexFields {
  return {
    ...(entry.scope !== undefined ? { scope: entry.scope } : {}),
    ...(entry.authHandler !== undefined
      ? { authHandler: entry.authHandler }
      : {}),
    ...(entry.accountConnectionId !== undefined
      ? { accountConnectionId: entry.accountConnectionId }
      : {}),
  };
}

const warnedServerIds = new Set<string>();

function warnOnce(message: string, serverId: string): void {
  const key = `${message}\u0000${serverId}`;
  if (warnedServerIds.has(key)) return;
  warnedServerIds.add(key);
  logMainProcessWarn(message, { serverId });
}

/**
 * The routing fields of one server, from an index read in hand. A
 * `presentation` read carries every stored row's routing fields and is
 * matched as main's own file read matched before CAN-10371: the first row
 * with the id, whatever its other fields.
 */
export function lookupMcpAccountIndexEntry(
  read: Pick<McpServerIndexRead, 'index' | 'state' | 'routing'>,
  serverId: string,
): McpAccountIndexLookup {
  if (read.routing !== undefined) {
    const row = read.routing.find((candidate) => candidate.id === serverId);
    if (!row) return { kind: 'none' };
    if (!read.index.servers.some((entry) => entry.id === serverId)) {
      warnOnce(
        'MCP server routed from an index row it could not list',
        serverId,
      );
    }
    return { kind: 'row', fields: accountIndexFields(row) };
  }
  const entry = read.index.servers.find((row) => row.id === serverId);
  if (entry) return { kind: 'row', fields: accountIndexFields(entry) };
  return read.state === 'presentation' || read.state === 'unusable'
    ? { kind: 'unknown' }
    : { kind: 'none' };
}

/**
 * A lookup as routing uses it: an `unknown` row routes with no binding, as
 * before CAN-10371, and is logged (D-c: never refuse what that routed).
 */
export function mcpAccountRoutingFields(
  lookup: McpAccountIndexLookup,
  serverId: string,
): McpAccountIndexFields | undefined {
  if (lookup.kind === 'row') return lookup.fields;
  if (lookup.kind === 'unknown') {
    warnOnce('MCP server routed without its index row', serverId);
  }
  return undefined;
}

/** {@link lookupMcpAccountIndexEntry} over a fresh daemon read. */
export async function readMcpAccountIndexLookup(
  serverId: string,
  options?: McpServerReadOptions,
): Promise<McpAccountIndexLookup> {
  return lookupMcpAccountIndexEntry(
    await readMcpServerIndexFromDaemon(options),
    serverId,
  );
}

/**
 * The index is the owner of scope and account binding, not the definition.
 * Read through the daemon (CAN-10371): an outage throws its refusal rather
 * than reading as "no binding". Hot paths that already hold an index use
 * {@link lookupMcpAccountIndexEntry}.
 */
export async function readMcpAccountIndexEntry(
  serverId: string,
  options?: McpServerReadOptions,
): Promise<McpAccountIndexFields | undefined> {
  return mcpAccountRoutingFields(
    await readMcpAccountIndexLookup(serverId, options),
    serverId,
  );
}

/**
 * {@link readMcpAccountIndexEntry} for a batch, such as one delegation
 * projection: the index is read once, on first use, and a refusal stays
 * refused for the batch (rule 4, CAN-10371).
 */
export function mcpAccountIndexEntriesOnce(
  index: McpDeviceIndex = deviceIndexOnce(),
): (serverId: string) => Promise<McpAccountIndexFields | undefined> {
  return async (serverId) =>
    mcpAccountRoutingFields(
      lookupMcpAccountIndexEntry(await index(), serverId),
      serverId,
    );
}

export function pluginMcpCuratedKey(
  raw: Record<string, unknown>,
): string | undefined {
  const curated = raw.curated;
  return curated &&
    typeof curated === 'object' &&
    'key' in curated &&
    typeof curated.key === 'string'
    ? curated.key
    : undefined;
}

/**
 * Register a temporary route for discovery/health and always dispose it. An
 * account row has no device definition, so it names its connection directly.
 */
export async function withAccountMcpProxy<T>(
  definition: McpServerDefinitionData,
  config: McpServerConfigData,
  proxy: McpHttpProxyServiceForResolver,
  port: number,
  run: (definition: McpServerDefinitionData) => Promise<T>,
  /**
   * The connection the caller already resolved, possibly none; omitted, the
   * index is read for it.
   */
  routing?: McpAccountRouting,
): Promise<T> {
  const { upstreamUrl } = await resolveAccountMcpProxyTarget({
    curatedKey: definition.curated?.key,
    accountConnectionId: routing
      ? routing.accountConnectionId
      : (await readMcpAccountIndexEntry(definition.id))?.accountConnectionId,
    configId: config.id,
  });
  await proxy.ensureStarted(port);
  const routeId = await proxy.registerRoute({
    sessionId: null,
    serverId: definition.id,
    configId: config.id,
    displayName: definition.name,
    upstreamUrl,
    headers: {},
    oauthEnabled: false,
    authSupplier: 'canopy-cloud',
  });
  try {
    return await run({
      ...definition,
      url: proxy.getProxyUrl(routeId),
      headers: undefined,
      oauth: undefined,
    });
  } finally {
    proxy.unregisterRoute(routeId);
  }
}
