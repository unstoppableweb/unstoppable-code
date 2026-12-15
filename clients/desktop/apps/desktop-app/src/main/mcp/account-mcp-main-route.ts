import { CanopyOperationError } from '@canopy/core-runtime';
import type { AccountMcpConnectionSummary } from '@canopy/execution-engine/types/mcp-servers';
import { isTransientCanopyCloudFailure } from '../canopy-cloud/client';
import {
  accountMcpConnectionsChanged,
  listAccountMcpConnections,
  removeAccountMcpConnection,
} from '../canopy-cloud/mcp-connections';
import {
  isMcpAccountRouteUnavailable,
  listAccountMcpConnectionsSend,
  mainRouteRead,
  mainRouteWrite,
  removeAccountMcpConnectionSend,
} from '../lib/daemon-mcp-account-route';

/**
 * Main's own account MCP calls on the daemon route (CAN-9911 S12-G, Ruling
 * 13:52 Dec 14). The route decides daemon or in process; the callers keep
 * their outage contracts. Main's other list readers stay in process until
 * the daemon list keeps main's cache, full rows and scope claims.
 */
export function listAccountMcpConnectionsOnMain(): Promise<
  AccountMcpConnectionSummary[]
> {
  return mainRouteRead(
    'core.catalog.mcpAccount.list',
    listAccountMcpConnectionsSend(),
    listAccountMcpConnections,
  );
}

/**
 * The list could not be read right now: a transient cloud failure, the
 * route's outage or account switch, or any daemon answer (which, for a read,
 * is a failed cloud request, never a verdict on a connection).
 */
export function isAccountMcpListUnavailable(error: unknown): boolean {
  return (
    isTransientCanopyCloudFailure(error) ||
    isMcpAccountRouteUnavailable(error) ||
    error instanceof CanopyOperationError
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
