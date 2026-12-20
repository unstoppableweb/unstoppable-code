import type { CanopyHandlerContext, RuntimeModule } from '@canopy/core-runtime';
import { CORE_CATALOG_MCP_ACCOUNT_QUERY_DEFINITIONS } from '@canopy/protocol/canopy-core';
import type { AccountMcpConnection } from '@canopy/protocol/mcp-servers';

/*
 * CAN-10590: reads of the daemon's own `core.catalog.mcpAccount.list` (its
 * 60 s per-account cache, the list main's `listAccountMcpConnectionsOnMain`
 * reads) for daemon-internal consumers: catalog materialization, and the W5
 * plugins and Cowork saves that resolve legacy `account:<connectionId>`
 * refs. Every read names the account; the handler refuses any other.
 */

/** A full list row: one that carries its route and enabled tools. */
export type DaemonAccountMcpListRow = AccountMcpConnection & {
  readonly routeId: string;
  readonly enabledTools: Exclude<
    AccountMcpConnection['enabledTools'],
    undefined
  >;
};

/**
 * One full list read for `accountId` through the registered handler. Throws
 * what the handler throws; a reply that isn't the full list is null.
 */
export async function readDaemonAccountMcpList(
  ops: RuntimeModule,
  authorityId: string,
  accountId: string,
  options: {
    readonly signal: AbortSignal;
    readonly fresh?: boolean;
    /** Names the consumer in the call's caller and request id. */
    readonly consumer: string;
  },
): Promise<DaemonAccountMcpListRow[] | null> {
  const list = ops.handlers.queries['core.catalog.mcpAccount.list'];
  if (!list) return null;
  const context: CanopyHandlerContext = {
    requestId: options.consumer,
    caller: {
      principalId: 'core',
      clientInstanceId: options.consumer,
      authorityId,
      interfaceKind: 'daemon',
      grants: ['core.catalog.mcpAccount.read'],
    },
    signal: options.signal,
    metadata: { expectedCloudAccountId: accountId },
  };
  const raw: unknown = await list(
    { full: true, fresh: options.fresh === true },
    context,
  );
  const parsed =
    CORE_CATALOG_MCP_ACCOUNT_QUERY_DEFINITIONS[
      'core.catalog.mcpAccount.list'
    ].result.safeParse(raw);
  if (!parsed.success) return null;
  return parsed.data.connections.flatMap((row) =>
    row.routeId !== undefined && row.enabledTools !== undefined
      ? [{ ...row, routeId: row.routeId, enabledTools: row.enabledTools }]
      : [],
  );
}

/** As main's selection loaders wait (`ACCOUNT_MCP_REF_LOADER_WAIT`). */
export const DAEMON_ACCOUNT_MCP_REF_WAIT_MS = 1_000;

/**
 * The account's list for resolving legacy refs, or null: no account named,
 * any refusal or failure (another account, signed out, no cloud), a malformed
 * reply, or no answer within `waitMs`. A late read still fills the cache for
 * the next call. Never throws.
 */
export function createDaemonAccountMcpRefListReader(
  ops: RuntimeModule,
  authorityId: string,
  waitMs = DAEMON_ACCOUNT_MCP_REF_WAIT_MS,
): (accountId: string) => Promise<DaemonAccountMcpListRow[] | null> {
  return async (accountId) => {
    const account = accountId.trim();
    if (!account) return null;
    const abandoned = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        abandoned.abort();
        resolve(null);
      }, waitMs);
      timer.unref?.();
    });
    const read = readDaemonAccountMcpList(ops, authorityId, account, {
      signal: abandoned.signal,
      consumer: 'daemon-account-mcp-refs',
    }).catch((): null => null);
    try {
      return await Promise.race([read, timeout]);
    } finally {
      clearTimeout(timer);
    }
  };
}
