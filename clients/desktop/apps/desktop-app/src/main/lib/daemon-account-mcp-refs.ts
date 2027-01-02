import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { accountMcpConnectionsAvailable } from '../local-only/hosted-features';
import { peekCanopyCloudAccountId } from './canopy-cloud-account-store';

export function accountMcpRefsSaveAccount(): string | null {
  return peekCanopyCloudAccountId() ?? null;
}

export async function daemonAccountMcpRefsAccount(
  client: {
    readonly manifest: Pick<
      ElectronDaemonClient['manifest'],
      'schemaRevisions'
    >;
  },
  operation: string,
  revision: number,
  accountId: string | null,
): Promise<string | null> {
  const advertised =
    (client.manifest.schemaRevisions?.get(operation) ?? 1) >= revision;
  if (!advertised || !accountMcpConnectionsAvailable()) return null;
  const { isDaemonMcpAccountReadRouteSelected } =
    await import('./daemon-mcp-account-route');
  if (!isDaemonMcpAccountReadRouteSelected()) return null;
  const account = accountId?.trim();
  return account ? account : null;
}
