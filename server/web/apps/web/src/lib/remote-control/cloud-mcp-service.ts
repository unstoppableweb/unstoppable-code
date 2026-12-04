/**
 * Browser reads for the account-level MCP rows of the portal Marketplace
 * (REG-3007). These go straight to the cloud `/api/cloud/*` routes with the
 * session cookie, so they work without a paired desktop. Reads resolve failures to `null` so callers render a
 * retryable notice; the tool-policy calls throw for the editor to report.
 */
import {
  isCuratedMcpServerListResponse,
  type CuratedMcpServerEntry,
} from '@canopy/protocol/mcp-catalog';
import {
  ACCOUNT_MCP_TOOLS_REAUTH_REQUIRED,
  type AccountMcpConnection,
  type AccountMcpUpstreamTool,
} from '@canopy/protocol/mcp-servers';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import {
  CURATED_MCP_SERVERS_PATH,
  MCP_CONNECTIONS_PATH,
} from '@/lib/first-screen/first-screen-paths';
import type { FirstScreenRead } from '@/lib/first-screen/first-screen-payload';
import { firstScreenOrFetch } from '@/lib/first-screen/first-screen-response';
import { withDeadline } from './safe-fetch';
import type { AccountMcpStartRequests } from './mcp-sign-in-page-state';

const MCP_READ_TIMEOUT_MS = 15_000;

export interface AccountMcpStartData {
  authorizationUrl?: string;
  connection?: { serverKey?: unknown; configId?: unknown };
}

/** A successful Marketplace start takes ownership only for an accepted target. */
export function acknowledgeAccountMcpStart(
  requests: AccountMcpStartRequests | undefined,
  target: { serverKey: string; configId: string; addAccount?: true },
  result: AccountMcpStartData,
  attemptId: string | undefined,
): 'saved-add' | 'accepted' | null {
  if (
    !requests ||
    (!result.authorizationUrl &&
      (result.connection?.serverKey !== target.serverKey ||
        result.connection?.configId !== target.configId))
  )
    return null;

  const recoversSavedAdd = requests.acceptAttempt(
    target.serverKey,
    target.configId,
    result.authorizationUrl ? attemptId : undefined,
  );
  if (!target.addAccount) return recoversSavedAdd ? 'saved-add' : 'accepted';
  requests.recordSavedAdd(target.serverKey, target.configId);
  return 'saved-add';
}

interface CloudMcpFetchOptions {
  signal?: AbortSignal;
  /** A first-screen read that answers this request in place of the network. */
  firstScreen?: FirstScreenRead | PromiseLike<FirstScreenRead | undefined>;
}

/** The curated servers a `/cloud/mcp-servers/curated` answer lists. */
export function curatedMcpServersOf(
  status: number,
  body: unknown,
): CuratedMcpServerEntry[] | null {
  if (status < 200 || status >= 300) return null;
  return isCuratedMcpServerListResponse(body) ? body.servers : null;
}

export async function fetchCloudCuratedMcpServers(
  options: CloudMcpFetchOptions = {},
): Promise<CuratedMcpServerEntry[] | null> {
  try {
    return await withDeadline(
      MCP_READ_TIMEOUT_MS,
      options.signal,
      async (signal) => {
        const response = await firstScreenOrFetch(options.firstScreen, () =>
          fetchBackendUrl(CURATED_MCP_SERVERS_PATH, { signal }),
        );
        return curatedMcpServersOf(
          response.status,
          response.ok ? await response.json() : null,
        );
      },
    );
  } catch {
    return null;
  }
}

const CONNECTION_STATUSES: ReadonlySet<unknown> = new Set([
  'PENDING',
  'CONNECTED',
  'REAUTH_REQUIRED',
  'DISCONNECTED',
]);
const AUTH_MODES: ReadonlySet<unknown> = new Set([
  undefined,
  'OAUTH',
  'BEARER',
  'NONE',
]);

function isAccountMcpConnection(value: unknown): value is AccountMcpConnection {
  if (typeof value !== 'object' || value === null) return false;
  const row: Partial<Record<keyof AccountMcpConnection, unknown>> = value;
  return (
    typeof row.id === 'string' &&
    typeof row.serverKey === 'string' &&
    typeof row.configId === 'string' &&
    typeof row.displayName === 'string' &&
    typeof row.routeId === 'string' &&
    CONNECTION_STATUSES.has(row.status) &&
    (row.kind === 'CURATED' || row.kind === 'CUSTOM') &&
    AUTH_MODES.has(row.authMode) &&
    (row.lastError == null || typeof row.lastError === 'string') &&
    (row.upstreamHost === undefined || typeof row.upstreamHost === 'string') &&
    (row.hasExtraHeaders === undefined ||
      typeof row.hasExtraHeaders === 'boolean') &&
    (row.enabled === undefined || typeof row.enabled === 'boolean') &&
    (row.enabledTools === null ||
      (Array.isArray(row.enabledTools) &&
        row.enabledTools.every((tool) => typeof tool === 'string')))
  );
}

/**
 * The signed-in account's MCP connections. A 404 is the route's answer while
 * `canopy-shared-mcp-account-connections` is off for this user, which is
 * "no connections", not a failure.
 */
export async function fetchAccountMcpConnections(
  options: CloudMcpFetchOptions = {},
): Promise<AccountMcpConnection[] | null> {
  return (await fetchAccountMcpConnectionRead(options)).rows;
}

/** A complete account-list result can settle the absence of a saved row. */
export async function fetchAccountMcpConnectionRead(
  options: CloudMcpFetchOptions = {},
): Promise<{ rows: AccountMcpConnection[] | null; complete: boolean }> {
  try {
    return await withDeadline(
      MCP_READ_TIMEOUT_MS,
      options.signal,
      async (signal) => {
        const response = await firstScreenOrFetch(options.firstScreen, () =>
          fetchBackendUrl(MCP_CONNECTIONS_PATH, { signal }),
        );
        const rows = accountMcpConnectionsOf(
          response.status,
          response.ok ? await response.json() : null,
        );
        return { rows, complete: response.status === 200 && rows !== null };
      },
    );
  } catch {
    return { rows: null, complete: false };
  }
}

/** The connections a `/cloud/mcp-connections` answer lists. */
export function accountMcpConnectionsOf(
  status: number,
  body: unknown,
): AccountMcpConnection[] | null {
  if (status === 404) return [];
  if (status < 200 || status >= 300) return null;
  if (
    typeof body !== 'object' ||
    body === null ||
    !('connections' in body) ||
    !Array.isArray(body.connections) ||
    !body.connections.every(isAccountMcpConnection)
  )
    return null;
  return body.connections;
}

/** Resolves with whether the cloud removed the connection. */
/**
 * Dispatched on the window after an account connection is disconnected, so
 * readers of what it changes (the recommendation cues, CAN-8460) read again.
 */
export const ACCOUNT_MCP_CONNECTIONS_CHANGED_EVENT =
  'canopy:account-mcp-connections-changed';

export async function disconnectAccountMcpConnection(
  connectionId: string,
): Promise<boolean> {
  try {
    const response = await fetchBackendUrl(
      `/cloud/mcp-connections/${encodeURIComponent(connectionId)}`,
      { method: 'DELETE' },
    );
    if (response.ok && typeof window !== 'undefined')
      window.dispatchEvent(new Event(ACCOUNT_MCP_CONNECTIONS_CHANGED_EVENT));
    return response.ok;
  } catch {
    return false;
  }
}

function toUpstreamTool(value: unknown): AccountMcpUpstreamTool | null {
  if (typeof value !== 'object' || value === null) return null;
  const name: unknown = Reflect.get(value, 'name');
  if (typeof name !== 'string' || !name) return null;
  const title: unknown = Reflect.get(value, 'title');
  const description: unknown = Reflect.get(value, 'description');
  return {
    name,
    ...(typeof title === 'string' ? { title } : {}),
    ...(typeof description === 'string' ? { description } : {}),
  };
}

/** Every tool the connection's server offers, before its tool policy applies. */
export async function fetchAccountMcpUpstreamTools(
  connectionId: string,
): Promise<AccountMcpUpstreamTool[]> {
  const response = await fetchBackendUrl(
    `/cloud/mcp-connections/${encodeURIComponent(connectionId)}/tools`,
    { cache: 'no-store' },
  );
  if (response.status === 409)
    throw new Error(ACCOUNT_MCP_TOOLS_REAUTH_REQUIRED);
  if (!response.ok) throw new Error('tools_unavailable');
  const body: unknown = await response.json();
  const tools: unknown =
    typeof body === 'object' && body !== null
      ? Reflect.get(body, 'tools')
      : null;
  if (!Array.isArray(tools)) throw new Error('tools_unavailable');
  return tools
    .map(toUpstreamTool)
    .filter((tool): tool is AccountMcpUpstreamTool => tool !== null);
}

/** Turns the connection on or off for chats; its sign-in and tools stay. */
export async function saveAccountMcpConnectionEnabled(
  connectionId: string,
  enabled: boolean,
): Promise<void> {
  const response = await fetchBackendUrl(
    `/cloud/mcp-connections/${encodeURIComponent(connectionId)}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    },
  );
  if (!response.ok) throw new Error('update_failed');
}

/** Saves the connection's tool policy; null allows every tool. */
export async function saveAccountMcpEnabledTools(
  connectionId: string,
  enabledTools: string[] | null,
): Promise<void> {
  const response = await fetchBackendUrl(
    `/cloud/mcp-connections/${encodeURIComponent(connectionId)}/tools`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabledTools }),
    },
  );
  if (!response.ok) throw new Error('tools_failed');
}
