/**
 * Browser calls that edit or remove one account MCP connection in place
 * (REG-3015) through the cloud session routes. Both need a cloud that
 * advertises `ACCOUNT_MCP_CONNECTION_EDIT_CAPABILITY`.
 */
import { ACCOUNT_MCP_CONNECTIONS_CHANGED_EVENT } from '@/lib/remote-control/cloud-mcp-service';
import type {
  AccountMcpConnection,
  UpdateAccountMcpConnectionRequest,
} from '@canopy/protocol/mcp-servers';
import { fetchBackendUrl } from '@/lib/backend-api/base';

export type UpdateAccountMcpConnectionResult =
  | { ok: true; connection: AccountMcpConnection }
  | { ok: false; code: string; header?: string };

const STATUSES: ReadonlySet<unknown> = new Set<AccountMcpConnection['status']>([
  'PENDING',
  'CONNECTED',
  'REAUTH_REQUIRED',
  'DISCONNECTED',
]);
const AUTH_MODES: ReadonlySet<unknown> = new Set<
  AccountMcpConnection['authMode']
>([undefined, 'OAUTH', 'BEARER', 'NONE']);

function optionalOf(value: unknown, type: 'string' | 'boolean'): boolean {
  return value === undefined || typeof value === type;
}

function isConnection(value: unknown): value is AccountMcpConnection {
  if (typeof value !== 'object' || value === null) return false;
  const row: Partial<Record<keyof AccountMcpConnection, unknown>> = value;
  const tools = row.enabledTools;
  return (
    ['id', 'serverKey', 'configId', 'displayName', 'routeId'].every(
      (key): boolean => typeof Reflect.get(value, key) === 'string',
    ) &&
    STATUSES.has(row.status) &&
    (row.kind === 'CURATED' || row.kind === 'CUSTOM') &&
    AUTH_MODES.has(row.authMode) &&
    optionalOf(row.upstreamHost, 'string') &&
    optionalOf(row.hasExtraHeaders, 'boolean') &&
    (tools === null ||
      (Array.isArray(tools) &&
        tools.every((tool): boolean => typeof tool === 'string')))
  );
}

function stringField(body: unknown, key: string): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const value: unknown = Reflect.get(body, key);
  return typeof value === 'string' && value !== '' ? value : undefined;
}

async function readJson(response: Response): Promise<unknown> {
  try {
    const body: unknown = await response.json();
    return body;
  } catch {
    return null;
  }
}

/**
 * Saves an edit to one connection. Omitted fields keep their stored value; a
 * refusal carries the cloud's `code` (or `error`) and, for header problems,
 * the refused header's name.
 */
export async function updateAccountMcpConnection(
  connectionId: string,
  request: UpdateAccountMcpConnectionRequest,
): Promise<UpdateAccountMcpConnectionResult> {
  let response: Response;
  try {
    response = await fetchBackendUrl(
      `/cloud/mcp-connections/${encodeURIComponent(connectionId)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      },
    );
  } catch {
    return { ok: false, code: 'network_error' };
  }
  const body = await readJson(response);
  if (response.ok) {
    const connection: unknown =
      typeof body === 'object' && body !== null
        ? Reflect.get(body, 'connection')
        : undefined;
    if (!isConnection(connection))
      return { ok: false, code: 'invalid_response' };
    // An edit can make the account usable: the recommendation cues
    // (CAN-8460) read again.
    window.dispatchEvent(new Event(ACCOUNT_MCP_CONNECTIONS_CHANGED_EVENT));
    return { ok: true, connection };
  }
  const header = stringField(body, 'header');
  return {
    ok: false,
    code:
      stringField(body, 'code') ??
      stringField(body, 'error') ??
      'update_failed',
    ...(header === undefined ? {} : { header }),
  };
}

/**
 * Deletes the connection from the account outright instead of leaving it
 * disconnected. Resolves with whether the cloud removed it.
 */
export async function removeAccountMcpConnection(
  connectionId: string,
): Promise<boolean> {
  try {
    const response = await fetchBackendUrl(
      `/cloud/mcp-connections/${encodeURIComponent(connectionId)}?remove=1`,
      { method: 'DELETE' },
    );
    // What it changes (the recommendation cues, CAN-8460) reads again.
    if (response.ok)
      window.dispatchEvent(new Event(ACCOUNT_MCP_CONNECTIONS_CHANGED_EVENT));
    return response.ok;
  } catch {
    return false;
  }
}
