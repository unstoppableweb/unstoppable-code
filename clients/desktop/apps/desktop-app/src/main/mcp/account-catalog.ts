import { AccountMcpConnectionError } from '@canopy/execution-engine/types/mcp-servers';
import type {
  AccountMcpConnection,
  McpServersIndexFile,
} from '@canopy/execution-engine/types/mcp-servers';
import type {
  ChatTabPluginSelections,
  PluginSelectionTombstones,
} from '@canopy/desktop-shared/types';
import {
  hasLegacyAccountMcpRefs,
  normalizeAccountMcpSelectionRefs,
  normalizeAccountMcpTombstoneRefs,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { mergeAccountMcpInventory } from '@canopy/ui-app/capability/accountMcpRows';
import { accountMcpConnectionsAvailable } from '../local-only/hosted-features';
import { CanopyCloudClientError } from '../canopy-cloud/client';
import { peekCanopyCloudAccountId } from '../lib/canopy-cloud-account-store';
import type * as AccountMcpMainRoute from './account-mcp-main-route';

export {
  accountMcpIndexEntry,
  mergeAccountMcpInventory,
} from '@canopy/ui-app/capability/accountMcpRows';

/**
 * Account MCP connections live with the hosted account, so a local-only
 * build has none (docs/local-only-build.md).
 */
export { accountMcpConnectionsAvailable };

/**
 * The daemon route, loaded on first use: it reaches Electron main's IPC error
 * policy, which reads `app` when loaded, and this module sits under
 * workspace persistence that Electron-free callers load (CAN-9911 S2).
 */
function mainRoute(): Promise<typeof AccountMcpMainRoute> {
  return import('./account-mcp-main-route');
}

interface AccountMcpRefLoadOptions {
  /** Loaders on hydration paths give up after this long and keep the refs. */
  waitMs?: number;
  /**
   * The account the refs resolve for, sampled when a save arrived (CAN-10590).
   * While another account, or none, is signed in before or after the read,
   * the list isn't that account's, so the refs are kept.
   */
  accountId?: string | null;
}

async function withinWait(
  request: Promise<AccountMcpConnection[] | null>,
  waitMs: number | undefined,
): Promise<AccountMcpConnection[] | null> {
  if (waitMs === undefined) return request;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve): void => {
    timer = setTimeout((): void => resolve(null), waitMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([request, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Null when account connections are off or the list cannot be read, on the
 * daemon route (an outage or any daemon answer) as in process (CAN-9911 S2),
 * or isn't `options.accountId`'s.
 */
export async function loadAccountMcpRefConnections(
  options: AccountMcpRefLoadOptions = {},
): Promise<AccountMcpConnection[] | null> {
  const { accountId } = options;
  const signedInAsExpected = (): boolean =>
    accountId === undefined ||
    (peekCanopyCloudAccountId() ?? null) === accountId;
  if (!accountMcpConnectionsAvailable() || !signedInAsExpected()) return null;
  const request = mainRoute()
    .then((route) => route.listAccountMcpConnectionsOnMain())
    .catch((): AccountMcpConnection[] | null => null);
  const connections = await withinWait(request, options.waitMs);
  return signedInAsExpected() ? connections : null;
}

/** Selection loaders feeding pickers wait briefly, never for a slow cloud. */
export const ACCOUNT_MCP_REF_LOADER_WAIT: AccountMcpRefLoadOptions = {
  waitMs: 1_000,
};

/**
 * Read-time mapping of legacy `account:<connectionId>` refs to the shared
 * `{ serverId: serverKey, configId }` shape. Only selections that still carry
 * a legacy ref read the (cached) connection list. When it cannot be read the
 * refs are kept so resolution can warn; refs to deleted connections are
 * dropped and reported through `warnings`.
 */
export async function normalizeAccountMcpSelections<
  T extends ChatTabPluginSelections | undefined,
>(
  selections: T,
  warnings?: string[],
  options?: AccountMcpRefLoadOptions,
): Promise<T> {
  if (!selections || !hasLegacyAccountMcpRefs(selections)) return selections;
  const connections = await loadAccountMcpRefConnections(options);
  if (!connections) return selections;
  const normalized = normalizeAccountMcpSelectionRefs(selections, connections);
  if (normalized.dropped.length > 0)
    warnings?.push('Account MCP connection is unavailable. Connect again.');
  return normalized.selections;
}

export async function normalizeAccountMcpTombstones(
  tombstones: PluginSelectionTombstones | undefined,
  options?: AccountMcpRefLoadOptions,
): Promise<PluginSelectionTombstones | undefined> {
  if (!hasLegacyAccountMcpRefs(tombstones)) return tombstones;
  const connections = await loadAccountMcpRefConnections(options);
  return connections
    ? normalizeAccountMcpTombstoneRefs(tombstones, connections)
    : tombstones;
}

export async function withAccountMcpInventory(
  index: McpServersIndexFile,
): Promise<McpServersIndexFile> {
  if (!accountMcpConnectionsAvailable()) return index;
  const route = await mainRoute();
  try {
    const connections = await route.listAccountMcpConnectionsOnMain();
    if (!accountMcpConnectionsAvailable()) return index;
    return {
      ...index,
      servers: mergeAccountMcpInventory(index.servers, connections),
      accountConnectionsAvailable: true,
    };
  } catch (error) {
    // The daemon route's outage or account switch: nothing was learned about
    // the account, so the index stays as it is (CAN-9911 S2).
    if (route.isMcpAccountRouteUnavailable(error)) return index;
    if (
      error instanceof CanopyCloudClientError ||
      // Any daemon answer to the read is a failed cloud request.
      route.isAccountMcpRouteFailure(error) ||
      error instanceof AccountMcpConnectionError ||
      (typeof error === 'object' &&
        error !== null &&
        (('status' in error &&
          typeof error.status === 'number' &&
          error.status >= 400 &&
          error.status <= 599) ||
          ('code' in error &&
            typeof error.code === 'string' &&
            [
              'ECONNREFUSED',
              'ECONNRESET',
              'ENOTFOUND',
              'EAI_AGAIN',
              'ETIMEDOUT',
              'ENETUNREACH',
              'EHOSTUNREACH',
            ].includes(error.code))))
    )
      return {
        ...index,
        accountConnectionsAvailable: false,
        accountConnectionsUnavailableReason:
          error instanceof CanopyCloudClientError &&
          [
            'missing-api-key',
            'cloud-not-configured',
            'unsupported-capability',
          ].includes(error.code)
            ? 'sign-in-required'
            : 'unavailable',
      };
    throw error;
  }
}
