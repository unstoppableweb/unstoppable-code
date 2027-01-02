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
  accountMcpPinnedServerKey,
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

export { accountMcpConnectionsAvailable };

function mainRoute(): Promise<typeof AccountMcpMainRoute> {
  return import('./account-mcp-main-route');
}

interface AccountMcpRefLoadOptions {
  waitMs?: number;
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

export const ACCOUNT_MCP_REF_LOADER_WAIT: AccountMcpRefLoadOptions = {
  waitMs: 1_000,
};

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

export async function normalizeAccountMcpSelectionsKeepingPins(
  selections: ChatTabPluginSelections | undefined,
): Promise<ChatTabPluginSelections | undefined> {
  const refs = selections?.mcpServerRefs ?? [];
  const pins = refs.filter(
    (ref) =>
      ref.owner === undefined &&
      accountMcpPinnedServerKey(ref.serverId) !== undefined,
  );
  if (!selections || pins.length === 0)
    return normalizeAccountMcpSelections(selections);
  const rest = await normalizeAccountMcpSelections({
    ...selections,
    mcpServerRefs: refs.filter((ref) => !pins.includes(ref)),
  });
  return { ...rest, mcpServerRefs: [...(rest.mcpServerRefs ?? []), ...pins] };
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
    if (route.isMcpAccountRouteUnavailable(error)) return index;
    if (
      error instanceof CanopyCloudClientError ||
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
