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

let daemonReadGeneration: number | undefined;

export function isAccountMcpDaemonListStale(): boolean {
  return daemonReadGeneration !== accountMcpConnectionsGeneration();
}

export function noteAccountMcpDaemonListRead(generation: number): void {
  daemonReadGeneration = generation;
}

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

export function isAccountMcpListUnavailable(error: unknown): boolean {
  return (
    isTransientCanopyCloudFailure(error) || isAccountMcpRouteFailure(error)
  );
}

export function isAccountMcpRouteFailure(error: unknown): boolean {
  return (
    isMcpAccountRouteUnavailable(error) || error instanceof CanopyOperationError
  );
}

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
    accountMcpConnectionsChanged();
  }
}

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
