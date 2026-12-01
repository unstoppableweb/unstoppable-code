import { createHash } from 'node:crypto';
import {
  accountMcpAccountName,
  type AccountMcpConnection,
} from '@canopy/protocol/mcp-servers';

/**
 * The longest account name a cloud server name carries, so `mcp__<server>__
 * <tool>` stays within provider tool-name limits.
 */
const ACCOUNT_SERVER_NAME_MAX_LENGTH = 16;
/** Hex characters of the config digest a server name ends with. */
const CONFIG_DIGEST_LENGTH = 6;
/** Separates a server name's readable part from its config digest. */
const DIGEST_SEPARATOR = '--';

/** The fields of a hosted connection the naming reads. */
type NamedConnection = Pick<
  AccountMcpConnection,
  'serverKey' | 'configId' | 'label'
> & { readonly kind: string };

/** Only [A-Za-z0-9_-] reach a tool name; trailing dashes are dropped. */
function toolNameSafe(text: string): string {
  return text.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/-+$/g, '');
}

/** A short digest of a connection's immutable config id. */
function configDigest(serverKey: string, configId: string): string {
  return createHash('sha256')
    .update(
      JSON.stringify(['cloud-account-mcp-server-v1', serverKey, configId]),
    )
    .digest('hex')
    .slice(0, CONFIG_DIGEST_LENGTH);
}

/** The owner's curated accounts of the connection's connector. */
function siblingAccounts<T extends NamedConnection>(
  connection: NamedConnection,
  connections: readonly T[],
): T[] {
  if (connection.kind !== 'CURATED') return [];
  return connections.filter(
    (row) => row.kind === 'CURATED' && row.serverKey === connection.serverKey,
  );
}

/**
 * The name a cloud bundle gives an account MCP server, before collisions
 * with other servers are suffixed, and the account it names. The name becomes
 * the `.mcp.json` key, the Codex TOML table key and the `<server>` segment of
 * `mcp__<server>__<tool>`, so only [A-Za-z0-9_-] reach it.
 *
 * When the owner holds several accounts of a curated connector (CAN-6228),
 * each is named `<key>-<account>--<digest>`: the account so its tools say
 * which account they act as, and a digest of its immutable config, so an
 * approval maps the name back to exactly that account however the account
 * is named or renamed later ({@link cloudAccountForMcpServer}). Otherwise the
 * original account is the connector's key and an added one carries its
 * config, as before.
 */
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
  // The account part never brings `__`, which splits `mcp__<server>__<tool>`.
  const readable = toolNameSafe(
    `${key}-${account.slice(0, ACCOUNT_SERVER_NAME_MAX_LENGTH).replace(/_/g, '-')}`,
  ).replace(/-{2,}/g, '-');
  return {
    baseName: `${readable || toolNameSafe(key) || 'server'}${DIGEST_SEPARATOR}${configDigest(connection.serverKey, connection.configId)}`,
    account,
  };
}

/** The connector and account a cloud server name acts as. */
export interface CloudAccountMcpServerAccount {
  readonly connector: string;
  readonly account: string;
}

/**
 * The account a cloud bundle's server name acts as (CAN-6228), by the config
 * digest the name ends with, never by the account name it was built with: a
 * renamed account is still found, under its current name. Undefined for a
 * name without a digest, one the bundle suffixed for a clash, one no current
 * account or more than one matches, and an owner's only account, so that
 * approval shows its server name.
 */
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
