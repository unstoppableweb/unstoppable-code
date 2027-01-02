import { classifyError } from '@canopy/protocol/app-errors/classification';
import {
  AccountMcpConnectionError,
  type McpServerStatusEntry,
} from '@canopy/execution-engine/types/mcp-servers';
import { accountMcpConnectionsGeneration } from '../canopy-cloud/mcp-connections';
import {
  loadCanopyCloudAccount,
  peekCanopyCloudAccountId,
} from '../lib/canopy-cloud-account-store';
import { listMcpServerStatusesInDaemon } from '../lib/daemon-mcp-server-route';
import { accountMcpConnectionsAvailable } from './account-catalog';
import {
  isAccountMcpDaemonListStale,
  noteAccountMcpDaemonListRead,
} from './account-mcp-main-route';
import { unconfirmedAccountMcpReauthReport } from './account-reauth-reports';

const ACCOUNT_CHANGE_ATTEMPTS = 3;
const ACCOUNT_CHANGE_RETRY_MS = 250;

export async function readMainCloudAccountId(): Promise<string | undefined> {
  const peeked = peekCanopyCloudAccountId();
  const accountId =
    peeked === undefined
      ? (await loadCanopyCloudAccount().catch(() => null))?.account?.id
      : peeked;
  return typeof accountId === 'string' && accountId ? accountId : undefined;
}

export async function listMcpServerStatuses(): Promise<McpServerStatusEntry[]> {
  if (!accountMcpConnectionsAvailable())
    return (await listMcpServerStatusesInDaemon({})) ?? [];
  for (let attempt = 1; ; attempt += 1) {
    const accountId = await readMainCloudAccountId();
    const reauth =
      accountId === undefined
        ? undefined
        : unconfirmedAccountMcpReauthReport(accountId);
    const generation = accountMcpConnectionsGeneration();
    const statuses = await listMcpServerStatusesInDaemon({
      ...(accountId !== undefined
        ? {
            expectedCloudAccountId: accountId,
            freshAccounts: isAccountMcpDaemonListStale(),
            ...(reauth ? { reauth } : {}),
          }
        : {}),
    });
    if (statuses !== null && (await readMainCloudAccountId()) === accountId) {
      if (accountId !== undefined) noteAccountMcpDaemonListRead(generation);
      return statuses;
    }
    if (attempt === ACCOUNT_CHANGE_ATTEMPTS)
      throw classifyError(
        new AccountMcpConnectionError('account-changed'),
        'external.state_changed',
      );
    await new Promise<void>((resolve) => {
      setTimeout(resolve, ACCOUNT_CHANGE_RETRY_MS);
    });
  }
}
