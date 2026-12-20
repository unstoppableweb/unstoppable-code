import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { accountMcpConnectionsAvailable } from '../local-only/hosted-features';
import { peekCanopyCloudAccountId } from './canopy-cloud-account-store';

/*
 * CAN-10590: who resolves legacy `account:<connectionId>` MCP refs in a
 * daemon-decided plugins, Cowork or use-here save. A daemon advertising the
 * operation's revision resolves them from its own account list, for the
 * account main names in `_meta.expectedCloudAccountId`, so main sends the
 * selections as they are. Below that revision (a newer app attached to an
 * older daemon, `w5-refused-daemon.ts`), or where main reads the account list
 * in process, main keeps canonicalizing them before the send: compatibility
 * debt recorded in CAN-10590-legacy-account-refs-daemon.yaml, removed by
 * CAN-10573.
 */

/**
 * The signed-in account a save names, sampled when its request arrives.
 * Sampled after a queue or the daemon session's setup, a switch meanwhile
 * would map the refs against the new account's list and drop the old one's.
 * Named, a daemon now on another account refuses the list read and keeps the
 * refs as sent.
 */
export function accountMcpRefsSaveAccount(): string | null {
  return peekCanopyCloudAccountId() ?? null;
}

/**
 * The account to name when `client`'s daemon resolves legacy refs for
 * `operation` (it advertises `revision`, the build has account connections,
 * main's account list is the daemon's, and the save started signed in as
 * `accountId`), or null: main canonicalizes as before.
 */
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
  // Loaded only here: the settings dispatch that imports this module
  // shouldn't load the account route and its IPC error policy.
  const { isDaemonMcpAccountReadRouteSelected } =
    await import('./daemon-mcp-account-route');
  if (!isDaemonMcpAccountReadRouteSelected()) return null;
  const account = accountId?.trim();
  return account ? account : null;
}
