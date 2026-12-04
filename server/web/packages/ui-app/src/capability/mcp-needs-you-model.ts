import type {
  CatalogRecommendedConnectorsListResult,
  RecommendedConnectorScopeEntry,
} from '@canopy/protocol/canopy-core';

export interface McpNeedsYouAccount {
  readonly connectionId: string;
  readonly serverKey: string;
  readonly configId: string;
  readonly name: string;
  readonly label: string | null;
  readonly state:
    | 'expired'
    | 'unusable'
    | 'disabled'
    | 'unavailable'
    | 'connected';
  readonly isDefault: boolean;
  /**
   * For an unusable account: whether its sign-in is still in progress
   * (`true`) or ended without connecting (`false`). Absent where the host
   * can't tell.
   */
  readonly signingIn?: boolean;
}

/**
 * Whether the member's own defaults for a project select a usable account:
 * `'unknown'` when the host tracks the project but couldn't read it, null
 * when the host doesn't track project selections at all.
 */
export type ProjectSelection = boolean | 'unknown' | null;

/**
 * The member's accounts from the host inventory: `'unknown'` when the host
 * couldn't read them, null while they load or where the host has none.
 */
export type McpNeedsYouAccounts =
  | readonly McpNeedsYouAccount[]
  | 'unknown'
  | null;

export interface McpNeedsYouRow {
  readonly id: string;
  readonly serverKey: string;
  readonly name: string;
  readonly scopes: readonly RecommendedConnectorScopeEntry[];
  readonly action: 'connect' | 'use-here' | 'open' | 'review' | 'sign-in';
  readonly account: McpNeedsYouAccount | null;
  readonly deviceState?: 'desktop-only' | 'device-copy';
}

export interface McpNeedsYouModel {
  readonly rows: readonly McpNeedsYouRow[];
  readonly setAside: readonly McpNeedsYouRow[];
  readonly count: number;
}

export function recommendedScopeKey(
  scope: RecommendedConnectorScopeEntry,
): string {
  return scope.kind === 'project'
    ? `project:${scope.projectId}`
    : `organization:${scope.organizationId}`;
}

export function buildMcpNeedsYouModel(
  read: CatalogRecommendedConnectorsListResult | null,
  hostAccounts: McpNeedsYouAccounts,
  selectsUsableAccount: (
    projectId: string,
    serverKey: string,
    usableConnectionIds: ReadonlySet<string>,
    organizationId?: string,
  ) => ProjectSelection,
  /**
   * The same for an organization scope: false when some project of it the
   * host tracks doesn't select a usable account, true when every one does.
   * Absent where the host tracks no organization projects.
   */
  selectsUsableAccountInOrganization?: (
    organizationId: string,
    serverKey: string,
    usableConnectionIds: ReadonlySet<string>,
  ) => ProjectSelection,
  hasDeviceCopy?: (serverKey: string) => boolean,
  catalogDesktopOnlyKeys?: ReadonlySet<string>,
): McpNeedsYouModel {
  const rows: McpNeedsYouRow[] = [];
  const setAside: McpNeedsYouRow[] = [];
  // The server's brand check wins over the host inventory: an account it
  // calls unavailable never offers Sign in here. Whether an account is on,
  // signed in or expired comes from the inventory, which the host refreshes
  // more often than this read.
  const unavailable = new Set<string>();
  const desktopOnly = new Set(catalogDesktopOnlyKeys);
  for (const item of read?.items ?? []) {
    if (item.desktopOnly) desktopOnly.add(item.serverKey);
    for (const account of item.accounts)
      if (account.state === 'unavailable')
        unavailable.add(account.connectionId);
  }
  const accounts =
    hostAccounts === 'unknown'
      ? null
      : (hostAccounts?.map(
          (account): McpNeedsYouAccount =>
            desktopOnly.has(account.serverKey) ||
            unavailable.has(account.connectionId)
              ? { ...account, state: 'unavailable' }
              : account,
        ) ?? null);
  for (const item of read?.items ?? []) {
    const inventory =
      accounts?.filter((account) => account.serverKey === item.serverKey) ?? [];
    const usable = inventory.filter((account) => account.state === 'connected');
    const selected =
      usable.find((account) => account.isDefault) ?? usable[0] ?? null;
    const disabledOnly =
      inventory.length > 0 &&
      inventory.every((account) => account.state === 'disabled');
    const expired = inventory.some((account) => account.state === 'expired');
    const isDesktopOnly = desktopOnly.has(item.serverKey);
    const action = selected ? 'use-here' : disabledOnly ? 'review' : 'connect';
    const base: McpNeedsYouRow = {
      id: `recommended:${item.serverKey}`,
      serverKey: item.serverKey,
      name: item.name,
      scopes: [],
      action,
      account: selected ?? (disabledOnly ? (inventory[0] ?? null) : null),
      ...(isDesktopOnly
        ? { deviceState: 'desktop-only' }
        : action === 'connect' && hasDeviceCopy?.(item.serverKey)
          ? { deviceState: 'device-copy' }
          : {}),
    };
    const dismissed = item.scopes.filter((scope) => scope.dismissed);
    if (dismissed.length > 0)
      setAside.push({
        ...base,
        id: `aside:${item.serverKey}`,
        scopes: dismissed,
      });
    if (!isDesktopOnly && accounts === null && item.hasUsableAccount) {
      // The host couldn't read its accounts: keep the recommendation and its
      // Not now, opening the account the server says is connected.
      const known = item.accounts.find(
        (account) => account.state === 'connected',
      );
      const scopes = item.scopes.filter((scope) => !scope.dismissed);
      if (hostAccounts === 'unknown' && known && scopes.length > 0)
        rows.push({
          ...base,
          scopes,
          action: 'open',
          account: {
            connectionId: known.connectionId,
            serverKey: item.serverKey,
            configId: known.configId,
            name: item.name,
            label: known.label,
            state: 'connected',
            isDefault: known.isDefault,
          },
        });
      continue;
    }
    // An account the brand can't use is not a connection: the connector
    // itself is listed here, so Connect adds a working one.
    if (!selected && expired) continue;
    const usableIds = new Set(usable.map((account) => account.connectionId));
    const selection = (
      scope: RecommendedConnectorScopeEntry,
    ): ProjectSelection =>
      scope.kind === 'project'
        ? selectsUsableAccount(
            scope.projectId,
            item.serverKey,
            usableIds,
            scope.organizationId,
          )
        : (selectsUsableAccountInOrganization?.(
            scope.organizationId,
            item.serverKey,
            usableIds,
          ) ?? null);
    // With a usable account, a scope needs the member only when it doesn't
    // select one, or when the host couldn't read whether it does: unreadable
    // data keeps the row, with Open instead of Use here.
    const scopes = item.scopes.filter((scope) => {
      if (scope.dismissed) return false;
      if (!selected) return true;
      const selects = selection(scope);
      return selects === false || selects === 'unknown';
    });
    if (scopes.length > 0)
      rows.push({
        ...base,
        scopes,
        action:
          selected && !scopes.some((scope) => selection(scope) === false)
            ? 'open'
            : action,
      });
  }
  for (const account of accounts ?? []) {
    if (account.state !== 'expired') continue;
    const scopes =
      read?.items
        .find((item) => item.serverKey === account.serverKey)
        ?.scopes.filter((scope) => !scope.dismissed) ?? [];
    rows.push({
      id: `expired:${account.connectionId}`,
      serverKey: account.serverKey,
      name: account.name,
      scopes,
      action: 'sign-in',
      account,
    });
  }
  return { rows, setAside, count: rows.length };
}
