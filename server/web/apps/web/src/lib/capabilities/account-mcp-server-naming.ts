import { createHash } from 'node:crypto';
import {
  accountMcpAccountName,
  type AccountMcpConnection,
} from '@canopy/protocol/mcp-servers';

const ACCOUNT_SERVER_NAME_MAX_LENGTH = 16;
const CONFIG_DIGEST_LENGTH = 6;
const DIGEST_SEPARATOR = '--';

type NamedConnection = Pick<
  AccountMcpConnection,
  'serverKey' | 'configId' | 'label'
> & { readonly kind: string };

function toolNameSafe(text: string): string {
  return text.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/-+$/g, '');
}

function configDigest(serverKey: string, configId: string): string {
  return createHash('sha256')
    .update(
      JSON.stringify(['cloud-account-mcp-server-v1', serverKey, configId]),
    )
    .digest('hex')
    .slice(0, CONFIG_DIGEST_LENGTH);
}

function siblingAccounts<T extends NamedConnection>(
  connection: NamedConnection,
  connections: readonly T[],
): T[] {
  if (connection.kind !== 'CURATED') return [];
  return connections.filter(
    (row) => row.kind === 'CURATED' && row.serverKey === connection.serverKey,
  );
}

export function accountMcpServerNaming(
  key: string,
  connection: NamedConnection,
  connections: readonly NamedConnection[],
): { readonly baseName: string; readonly account: string | undefined } {
  if (siblingAccounts(connection, connections).length < 2) {
    const raw =
      connection.configId === 'default' ? key : `${key}-${connection.configId}`;
    return { baseName: toolNameSafe(raw) || key, account: undefined };
  }
  const account = accountMcpAccountName(connection);
  const readable = toolNameSafe(
    `${key}-${account.slice(0, ACCOUNT_SERVER_NAME_MAX_LENGTH).replace(/_/g, '-')}`,
  ).replace(/-{2,}/g, '-');
  return {
    baseName: `${readable || toolNameSafe(key) || 'server'}${DIGEST_SEPARATOR}${configDigest(connection.serverKey, connection.configId)}`,
    account,
  };
}

export interface CloudAccountMcpServerAccount {
  readonly connector: string;
  readonly account: string;
}

export function cloudAccountForMcpServer(
  serverName: string,
  connections: readonly (NamedConnection & {
    readonly displayName: string;
  })[],
): CloudAccountMcpServerAccount | undefined {
  const separator = serverName.lastIndexOf(DIGEST_SEPARATOR);
  if (separator < 0) return undefined;
  const digest = serverName.slice(separator + DIGEST_SEPARATOR.length);
  if (!new RegExp(`^[0-9a-f]{${CONFIG_DIGEST_LENGTH}}$`).test(digest))
    return undefined;
  const matches = connections.filter(
    (connection) =>
      siblingAccounts(connection, connections).length >= 2 &&
      serverName.startsWith(`${toolNameSafe(connection.serverKey)}-`) &&
      configDigest(connection.serverKey, connection.configId) === digest,
  );
  const [match] = matches;
  if (matches.length !== 1 || match === undefined) return undefined;
  return {
    connector: match.displayName,
    account: accountMcpAccountName(match),
  };
}
