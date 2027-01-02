import {
  accountMcpAccountName,
  type AccountMcpConnection,
} from '@canopy/protocol/mcp-servers';

export interface AccountMcpServerAccount {
  readonly connector: string;
  readonly account: string;
}

const accounts = new Map<string, AccountMcpServerAccount>();

export function accountMcpServerAccount(
  connection: Pick<
    AccountMcpConnection,
    'id' | 'kind' | 'serverKey' | 'configId' | 'displayName' | 'label'
  >,
  connections: readonly Pick<
    AccountMcpConnection,
    'id' | 'kind' | 'serverKey'
  >[],
): AccountMcpServerAccount | undefined {
  if (connection.kind !== 'CURATED') return undefined;
  const siblings = connections.filter(
    (row) => row.kind === 'CURATED' && row.serverKey === connection.serverKey,
  );
  if (siblings.length < 2) return undefined;
  return {
    connector: connection.displayName,
    account: accountMcpAccountName(connection),
  };
}

export function recordAccountMcpServerAccount(
  serverName: string,
  account: AccountMcpServerAccount,
): void {
  accounts.set(serverName, account);
}

export function lookupAccountMcpServerAccount(
  serverName: string,
): AccountMcpServerAccount | undefined {
  return accounts.get(serverName);
}

export function forgetAccountMcpServerAccount(serverName: string): void {
  accounts.delete(serverName);
}

export function forgetAccountMcpServerAccounts(): void {
  accounts.clear();
}
