import {
  withPersonalMcpAccount,
  type McpServerIndexEntry,
} from '@canopy/protocol/mcp-servers';
import { WORKSPACE_LABEL } from '@canopy/protocol';
import type { UnifiedEntrySurface } from '@canopy/ui-shared';

export {
  accountMcpAccountName,
  accountMcpConfigName,
  accountMcpIndexEntry,
  isDefaultAccountMcpConnection,
  mergeAccountMcpInventory,
} from '@canopy/protocol/mcp-servers';

export function findAccountMcpRow(
  rows: readonly McpServerIndexEntry[],
  serverId: string,
  configId?: string,
): McpServerIndexEntry | undefined {
  return rows.find(
    (row): boolean =>
      row.id === serverId &&
      row.accountConnection !== undefined &&
      (configId === undefined || row.accountConnection.configId === configId),
  );
}

export function pickerMcpServers(
  servers: readonly McpServerIndexEntry[],
): McpServerIndexEntry[] {
  return servers.flatMap((row): McpServerIndexEntry[] => [
    row,
    ...(row.deviceCopies ?? []).filter(
      (copy): boolean =>
        (copy.curatedKey === undefined || copy.curatedKey !== row.curatedKey) &&
        (copy.accountConnectionId === undefined ||
          copy.accountConnectionId !== row.accountConnectionId),
    ),
  ]);
}

export function isLoopbackMcpHost(host: string): boolean {
  const normalized = host
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, '$1')
    .replace(/\.$/, '');
  if (normalized === 'localhost' || normalized.endsWith('.localhost'))
    return true;
  if (normalized === '::1' || normalized === '0.0.0.0') return true;
  const octets = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(normalized);
  return (
    octets !== null &&
    octets.slice(1).every((octet): boolean => Number(octet) <= 255)
  );
}

export function customAccountMcpPromotable(row: McpServerIndexEntry): boolean {
  return (
    row.type === 'http' &&
    row.scope !== 'account' &&
    !row.accountConnectionId &&
    !row.accountConnection &&
    !row.curatedKey &&
    row.authHandler !== 'provider' &&
    row.urlScheme === 'https' &&
    row.urlHost !== undefined &&
    row.urlHost.length > 0 &&
    !isLoopbackMcpHost(row.urlHost)
  );
}

export function mcpServerRowSurface(
  row: McpServerIndexEntry,
): UnifiedEntrySurface {
  return row.scope === 'account' ||
    row.authHandler === 'account' ||
    row.accountConnectionId !== undefined ||
    row.accountConnection !== undefined
    ? 'cloud'
    : 'desktop';
}

export interface McpServerSelectionRef {
  readonly serverId: string;
  readonly configId: string;
}

function sameMcpServerRef(
  existing: McpServerSelectionRef,
  row: McpServerSelectionRef,
): boolean {
  if (existing.configId !== row.configId) return false;
  if (existing.serverId === row.serverId) return true;
  const separator = existing.serverId.indexOf('|');
  return (
    existing.serverId.startsWith('account:') &&
    separator !== -1 &&
    existing.serverId.slice(separator + 1) === row.serverId
  );
}

export function hasMcpServerRef(
  selections:
    | { mcpServerRefs?: readonly McpServerSelectionRef[] }
    | null
    | undefined,
  ref: McpServerSelectionRef,
): boolean {
  return (selections?.mcpServerRefs ?? []).some((existing): boolean =>
    sameMcpServerRef(existing, ref),
  );
}

export function withMcpServerRef<
  T extends { mcpServerRefs?: readonly McpServerSelectionRef[] },
>(selections: T, ref: McpServerSelectionRef): T {
  if (hasMcpServerRef(selections, ref)) return selections;
  return {
    ...selections,
    mcpServerRefs: [
      ...(selections.mcpServerRefs ?? []),
      { serverId: ref.serverId, configId: ref.configId },
    ],
  };
}

export function withoutMcpServerRef<
  T extends { mcpServerRefs?: readonly McpServerSelectionRef[] },
>(selections: T, ref: McpServerSelectionRef): T {
  if (!hasMcpServerRef(selections, ref)) return selections;
  return {
    ...selections,
    mcpServerRefs: (selections.mcpServerRefs ?? []).filter(
      (existing): boolean => !sameMcpServerRef(existing, ref),
    ),
  };
}

export function withMcpServerAccount<
  T extends { mcpServerRefs?: readonly McpServerSelectionRef[] },
>(
  selections: T,
  ref: McpServerSelectionRef,
  otherAccountConfigIds: readonly string[],
): T {
  return withPersonalMcpAccount(selections, ref, otherAccountConfigIds);
}

export function withAutomationSendAs<
  T extends { mcpServerRefs?: readonly McpServerSelectionRef[] },
>(
  selections: T,
  serverKey: string,
  configId: string,
  accountConfigIds: readonly string[],
): T {
  return withMcpServerAccount(selections, { serverId: serverKey, configId }, [
    ...accountConfigIds,
    ...(selections.mcpServerRefs ?? [])
      .filter((ref): boolean => ref.serverId === serverKey)
      .map((ref): string => ref.configId),
  ]);
}

export function toggledAccountSelection(
  selected: ReadonlySet<string>,
  key: string,
  siblingKeys: readonly string[] = [],
): Set<string> {
  const next = new Set(selected);
  if (next.has(key)) {
    next.delete(key);
    return next;
  }
  for (const sibling of siblingKeys) next.delete(sibling);
  next.add(key);
  return next;
}

const PROJECT_NOUN = WORKSPACE_LABEL.toLowerCase();

export const MCP_WORKSPACE_DEFAULTS_HINT = `Chats use it once you add it to a ${PROJECT_NOUN} or turn it on in a chat.`;

export const MCP_WORKSPACE_SETTINGS_HINT = `Chats use it once you add it in ${PROJECT_NOUN} settings or turn it on in a chat.`;
