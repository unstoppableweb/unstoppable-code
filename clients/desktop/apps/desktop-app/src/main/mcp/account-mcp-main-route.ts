import { CanopyOperationError } from '@canopy/core-runtime';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import {
  AccountMcpConnectionError,
  type AccountMcpConnection,
} from '@canopy/execution-engine/types/mcp-servers';
import {
  CanopyCloudClientError,
  isTransientCanopyCloudFailure,
} from '../canopy-cloud/client';
import {
  acceptDaemonAccountMcpList,
  accountMcpConnectionsChanged,
  accountMcpConnectionsGeneration,
  listAccountMcpConnections,
  removeAccountMcpConnection,
} from '../canopy-cloud/mcp-connections';
import { peekCanopyCloudAccountId } from '../lib/canopy-cloud-account-store';
import {
  isMcpAccountRouteUnavailable,
  listFullAccountMcpConnectionsSend,
  mainRouteRead,
  mainRouteWrite,
  removeAccountMcpConnectionSend,
} from '../lib/daemon-mcp-account-route';

export { isMcpAccountRouteUnavailable };

/** Main's cache generation the daemon's list cache was last read at. */
let daemonReadGeneration: number | undefined;

function fullRow(
  row: Partial<AccountMcpConnection> &
    Omit<AccountMcpConnection, 'routeId' | 'enabledTools'>,
): AccountMcpConnection {
  const { routeId, enabledTools } = row;
  if (routeId === undefined || enabledTools === undefined)
    throw new CanopyOperationError({
      kind: 'internal',
      message: 'The daemon answered a full list without full rows.',
      retry: { kind: 'never' },
    });
  return { ...row, routeId, enabledTools };
}

/**
 * Main's own account MCP list (CAN-9911 S2, Follow-up C of S12-G): full rows
 * from the daemon's 60 s per-account cache, which a change main made since
 * its last read drops first. The route decides daemon or in process; each
 * caller keeps its outage contract. A daemon answer renews main's cache and
 * hands its claims to the "All projects" fills, unless the account changed
 * while it was read, which refuses the rows as main's own list does.
 */
export async function listAccountMcpConnectionsOnMain(
  requireDaemon = false,
): Promise<AccountMcpConnection[]> {
  const generation = accountMcpConnectionsGeneration();
  const accountId = peekCanopyCloudAccountId();
  let inProcess = false;
  const listed = await mainRouteRead(
    'core.catalog.mcpAccount.list',
    listFullAccountMcpConnectionsSend(daemonReadGeneration !== generation),
    async () => {
      if (requireDaemon) throw new AccountMcpConnectionError('account-changed');
      inProcess = true;
      return { connections: await listAccountMcpConnections() };
    },
  );
  if (inProcess) return listed.connections.map(fullRow);
  const rows = listed.connections.map(fullRow);
  if (!accountId || peekCanopyCloudAccountId() !== accountId)
    throw new AccountMcpConnectionError('account-changed');
  daemonReadGeneration = generation;
  await acceptDaemonAccountMcpList(
    { ...listed, connections: rows },
    generation,
    accountId,
  );
  return rows;
}

/**
 * The list could not be read right now: a transient cloud failure, the
 * route's outage or account switch, or any daemon answer (which, for a read,
 * is a failed cloud request, never a verdict on a connection).
 */
export function isAccountMcpListUnavailable(error: unknown): boolean {
  return (
    isTransientCanopyCloudFailure(error) || isAccountMcpRouteFailure(error)
  );
}

/** The route's outage or account switch, or any daemon answer to a read. */
export function isAccountMcpRouteFailure(error: unknown): boolean {
  return (
    isMcpAccountRouteUnavailable(error) || error instanceof CanopyOperationError
  );
}

/**
 * `validateCurrent` runs right before the send on either path; if it throws,
 * nothing is sent. A definite daemon answer is never retried in process.
 */
export async function removeAccountMcpConnectionOnMain(
  id: string,
  validateCurrent?: () => Promise<void>,
): Promise<{ removed: boolean }> {
  try {
    return await mainRouteWrite(
      'core.catalog.mcpAccount.remove',
      removeAccountMcpConnectionSend(id, {}),
      () => removeAccountMcpConnection(id, {}, validateCurrent),
      { beforeSend: validateCurrent },
    );
  } finally {
    // An interrupted daemon removal may have completed: drop main's account
    // caches either way, as the IPC removal does (CAN-9911 S12).
    accountMcpConnectionsChanged();
  }
}

/**
 * The installed-items snapshot's account rows. Signed out, with no cloud
 * configured, or on a server without account connections, the account has
 * none. Any other failure still fails the snapshot, since the account's
 * Disabled connections can't be known.
 */
export async function listInstalledAccountMcpConnections(): Promise<
  AccountMcpConnection[]
> {
  try {
    return await listAccountMcpConnectionsOnMain();
  } catch (error) {
    if (
      error instanceof AccountMcpConnectionError &&
      error.code === 'account-changed'
    )
      throw classifyError(error, 'external.state_changed');
    // A daemon outage, or any daemon answer to the read: the rows are
    // unavailable right now, never "none" (CAN-9911 S2).
    if (isAccountMcpRouteFailure(error))
      throw classifyError(error, 'external.service_unavailable');
    if (
      error instanceof CanopyCloudClientError &&
      (error.code === 'missing-api-key' ||
        error.code === 'cloud-not-configured' ||
        error.code === 'unsupported-capability')
    )
      return [];
    throw error;
  }
}
