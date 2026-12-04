'use client';

import { ACCOUNT_MCP_CONNECTIONS_CHANGED_EVENT } from '@/lib/remote-control/cloud-mcp-service';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  resolveSelectedMcpServers,
  selectedMcpServerKey,
  type RemoteControlChatTabPluginSelections,
  type RemoteControlPluginCatalog,
  type RemoteControlPluginCatalogMcpServer,
  type SelectedMcpServerVia,
} from '@canopy/protocol/remote-control/shell';
import type { CuratedMcpUrlOption } from '@canopy/protocol/mcp-catalog';
import type { McpServersSectionItem } from '@canopy/ui-app';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import {
  getCloudCapabilityCatalogSnapshot,
  isCloudCapabilityCatalogLoadCurrent,
  startCloudCapabilityCatalogLoad,
  useCloudCapabilityCatalog,
  type CloudCapabilityCatalogLoad,
} from '@/lib/cloud-client/cloud-capability-catalog';
import {
  accountMcpConnectionRequiresAuth,
  useAccountMcpConnectionStart,
  dismissMcpCallbackFailure,
  type AccountMcpBlockedPopupPlan,
  mcpConnectFailure,
  useMcpCatalogRefresh,
  type AccountMcpConnectionRowState,
  type AccountMcpConnectionTarget,
  type AccountMcpOAuthClientDraft,
  type AccountMcpStartCredentials,
  type McpCallbackFailure,
  type McpConnectFailure,
} from '../chat/AccountMcpConnection';
import {
  accountMcpEndpointPlan,
  accountMcpEndpointTarget,
} from '../chat/account-mcp-endpoints';
import { saveAccountMcpConnectionEnabled } from '@/lib/remote-control/cloud-mcp-service';
import {
  coworkMcpItemStatus,
  coworkMcpServerState,
} from './cowork-mcp-manage-rows';
import { claimMcpAutoStart } from '@/lib/remote-control/mcp-sign-in-page-state';
import { selectWorktreeChatSummaries } from '../remote-control-chat-selectors';
import type { RemoteControlSessionShellState } from '../remote-control-types';

/** One Activity-rail row: the shared card item plus its account connection. */
export interface CoworkMcpServerItem extends McpServersSectionItem {
  readonly target: AccountMcpConnectionTarget;
  readonly connectionId?: string;
  readonly description: string;
  /** The user turned the connection off; it keeps its sign-in. */
  readonly turnedOff: boolean;
  /** The stored connection's endpoint, for a server with several. */
  readonly endpoint?: CuratedMcpUrlOption;
  /** This row is being turned on or off. */
  readonly toggling?: boolean;
  /** How the chat uses this server, when it does. */
  readonly via?: SelectedMcpServerVia;
}

/** A curated server selected for a chat: `pluginSelections.mcpServerRefs[n]`. */
export interface CoworkMcpServerRef {
  readonly serverId: string;
  readonly configId: string;
}

/**
 * The parts of a chat's plugin selection that decide its MCP servers: the
 * direct selections and the plugins, whose servers come from the catalog
 * (REG-3030).
 */
export type CoworkMcpSelections = Pick<
  RemoteControlChatTabPluginSelections,
  'pluginRefs' | 'mcpServerRefs'
>;

export interface CoworkMcpServersModel {
  /**
   * Every account server the user can connect, for Manage MCP servers:
   * connected first, then those needing reconnection, then the rest, each
   * group by name.
   */
  readonly servers: readonly CoworkMcpServerItem[];
  /**
   * The MCP Servers card's rows: only the servers the active chat selected,
   * by name, whatever their connection state, so a selected server that
   * lost its connection stays in view with Connect or Reconnect.
   */
  readonly chatServers: readonly CoworkMcpServerItem[];
  /**
   * Rows selected for the active chat that are on, by the dialog's own rule
   * ({@link coworkMcpServerState}).
   */
  readonly enabledCount: number;
  readonly loading: boolean;
  readonly error: string | null;
  /**
   * An OAuth callback that failed for a server not in {@link servers} (or
   * unknown), shown above the list; a failure for a listed server shows on
   * its row.
   */
  readonly callbackError: McpConnectFailure | null;
  /** {@link callbackError} for the card: a failure matching no card row. */
  readonly chatCallbackError: McpConnectFailure | null;
  readonly connectingKey: string | null;
  readonly disconnectingKey: string | null;
  readonly connect: (
    server: McpServersSectionItem,
    credentials?: AccountMcpStartCredentials,
  ) => void;
  /** Signs out: the stored credentials go, the server's settings stay. */
  readonly disconnect: (server: McpServersSectionItem) => void;
  /**
   * Lets chats use the server again, starting its sign-in when it has none
   * that works.
   */
  readonly turnOn: (
    server: McpServersSectionItem,
    credentials?: AccountMcpStartCredentials,
  ) => void;
  /** Stops chats using the server and keeps its sign-in. */
  readonly turnOff: (server: McpServersSectionItem) => void;
  readonly rowState: (
    server: McpServersSectionItem,
  ) => AccountMcpConnectionRowState | undefined;
  /**
   * Disconnect, on/off or callback failure for the row, cleared by the next
   * attempt.
   */
  readonly rowError: (
    server: McpServersSectionItem,
  ) => McpConnectFailure | null;
  readonly setBearerToken: (key: string, value: string) => void;
  readonly setOAuthClient: (
    key: string,
    draft: AccountMcpOAuthClientDraft,
  ) => void;
  readonly setEndpoint: (key: string, url: string) => void;
  readonly cancelAuthorization: (key: string) => void;
  readonly refresh: () => Promise<void>;
  /**
   * The catalog the rows come from, or null until it loads: resolves which
   * servers a selection's plugins bring.
   */
  readonly catalog: RemoteControlPluginCatalog | null;
}

/** The card's empty state: the active chat selected no MCP server. */
export const COWORK_MCP_SERVERS_EMPTY_LABEL = 'No MCP servers in this chat.';
/** Opens Manage MCP servers: the card's action and the dialog's title. */
export const COWORK_MCP_MANAGE_LABEL = 'Manage MCP servers';

const CATALOG_UNAVAILABLE = 'Couldn’t load MCP servers. Try again.';
const DISCONNECT_FAILED = 'Couldn’t disconnect. Try again.';
const TURN_ON_FAILED = "Couldn't turn this server on. Try again.";
const TURN_OFF_FAILED = "Couldn't turn this server off. Try again.";
const REFRESH_FAILED = 'Couldn’t refresh servers. Try again.';

export function coworkMcpServersSubtitle(
  model: Pick<CoworkMcpServersModel, 'loading' | 'enabledCount'>,
): string {
  if (model.loading) return 'Checking servers';
  if (model.enabledCount === 0) return 'No servers enabled';
  return `${model.enabledCount} server${model.enabledCount === 1 ? '' : 's'} enabled`;
}

export function coworkMcpServerKey(
  server: Pick<RemoteControlPluginCatalogMcpServer, 'serverId' | 'configId'>,
): string {
  return `${server.serverId}/${server.configId}`;
}

const EMPTY_KEYS: ReadonlySet<string> = new Set();
const NO_VIA: ReadonlyMap<string, SelectedMcpServerVia> = new Map();

/**
 * The plugin selection of the chat the rail describes, read from the same
 * projected summaries the composer picker seeds from. `selectedChatId` wins;
 * without one the worktree's active chat stands in, then its first tab in
 * the shell's own tab order (`selectWorktreeChatSummaries`), so the rail and
 * the shell never resolve a worktree to different chats.
 */
export function selectedCoworkPluginSelections(
  state: RemoteControlSessionShellState,
  worktreeLocalId: string,
  selectedChatId?: string,
): RemoteControlChatTabPluginSelections | undefined {
  const selected =
    selectedChatId === undefined
      ? undefined
      : state.chatSummaries.find((entry) => entry.chatId === selectedChatId);
  const ordered =
    selected === undefined
      ? selectWorktreeChatSummaries(state, worktreeLocalId)
      : [];
  const summary =
    selected ?? ordered.find((entry) => entry.active === true) ?? ordered[0];
  return summary?.pluginSelectionsDetail;
}

/** The endpoint a stored connection uses, for a server with several. */
function storedEndpoint(
  server: RemoteControlPluginCatalogMcpServer,
): CuratedMcpUrlOption | null {
  if ((server.urlOptions?.length ?? 0) < 2 || server.connectionId === undefined)
    return null;
  const plan = accountMcpEndpointPlan(server.urlOptions, server);
  return plan.kind === 'fixed' ? plan.option : null;
}

/**
 * Rows for the cowork MCP surfaces: account-tier catalog servers only, by
 * name. A catalog without `connectionState` (the account-connections flag is
 * off, or a desktop relay catalog) yields no rows, and provider-only servers
 * stay on desktop. `enabled` follows the chat's selection; the card lists
 * only those rows ({@link coworkMcpChatServerItems}) and Manage MCP servers
 * lists every row by connection state ({@link coworkMcpManageServerItems}).
 */
export function coworkMcpServerItems(
  servers: readonly RemoteControlPluginCatalogMcpServer[],
  selectedKeys: ReadonlySet<string> = EMPTY_KEYS,
  viaByKey: ReadonlyMap<string, SelectedMcpServerVia> = NO_VIA,
): CoworkMcpServerItem[] {
  const items: CoworkMcpServerItem[] = [];
  for (const server of servers) {
    const connectionState = server.connectionState;
    if (connectionState === undefined || connectionState === 'desktop_only')
      continue;
    const key = coworkMcpServerKey(server);
    const via = selectedKeys.has(key) ? viaByKey.get(key) : undefined;
    const endpoint = storedEndpoint(server);
    const target: AccountMcpConnectionTarget = {
      key,
      serverKey: server.serverId,
      configId: server.configId,
      connectionState,
      connectionRequiresAuth: accountMcpConnectionRequiresAuth(server),
      authMode: server.authMode,
      ...accountMcpEndpointTarget(
        server.urlOptions,
        server.connectionId === undefined ? null : server,
      ),
    };
    const turnedOff = server.connectionEnabled === false;
    items.push({
      key,
      source: 'account',
      displayName: server.serverName,
      description: server.description,
      turnedOff,
      ...(endpoint === null ? {} : { endpoint }),
      enabled: selectedKeys.has(key),
      configName: server.configName,
      ...coworkMcpItemStatus({
        target,
        turnedOff,
        ...(server.connectionId === undefined
          ? {}
          : { connectionId: server.connectionId }),
      }),
      canRefresh: false,
      canDisconnect:
        server.connectionId !== undefined &&
        (connectionState === 'connected' ||
          connectionState === 'reauth_required'),
      ...(server.connectionId === undefined
        ? {}
        : { connectionId: server.connectionId }),
      ...(via === undefined ? {} : { via }),
      // "From the {plugin} plugin" on the row's second line.
      ...(via?.kind === 'plugin'
        ? { viaPluginName: via.pluginDisplayName }
        : {}),
      target,
    });
  }
  return items.sort((left, right) =>
    left.displayName.localeCompare(right.displayName),
  );
}

/** The card's rows: the servers the active chat selected, in name order. */
export function coworkMcpChatServerItems<T extends McpServersSectionItem>(
  items: readonly T[],
): T[] {
  return items.filter((item) => item.enabled);
}

const MANAGE_GROUP_ORDER: Readonly<
  Partial<Record<McpServersSectionItem['authStatus'], number>>
> = {
  connected: 0,
  expired: 1,
};

/**
 * Manage MCP servers ordering: connected, then needing reconnection, then
 * not connected. The sort is stable over name-ordered rows, so each group
 * stays alphabetical.
 */
export function coworkMcpManageServerItems<T extends McpServersSectionItem>(
  items: readonly T[],
): T[] {
  return [...items].sort(
    (left, right) =>
      (MANAGE_GROUP_ORDER[left.authStatus] ?? 2) -
      (MANAGE_GROUP_ORDER[right.authStatus] ?? 2),
  );
}

interface SelectedServers {
  readonly keys: ReadonlySet<string>;
  readonly via: ReadonlyMap<string, SelectedMcpServerVia>;
}

const NO_SELECTED_SERVERS: SelectedServers = { keys: EMPTY_KEYS, via: NO_VIA };

/**
 * The servers `selections` uses, direct or through a plugin in `catalog`, as
 * keys and how each is used, with an identity that only changes when they
 * do: the summaries re-project on every streamed message, so the selection
 * object is fresh each time while the rows must not be.
 */
function useSelectedServers(
  selections: CoworkMcpSelections | undefined,
  catalog: RemoteControlPluginCatalog | null,
): SelectedServers {
  const fingerprint = resolveSelectedMcpServers(selections, catalog)
    .map(
      (server) =>
        `${selectedMcpServerKey(server)}\u0000${JSON.stringify(server.via)}`,
    )
    .sort()
    .join('\n');
  return useMemo(() => {
    if (fingerprint === '') return NO_SELECTED_SERVERS;
    const via = new Map<string, SelectedMcpServerVia>();
    for (const line of fingerprint.split('\n')) {
      const [key = '', json = '{}'] = line.split('\u0000');
      const parsed: unknown = JSON.parse(json);
      via.set(key, isVia(parsed) ? parsed : { kind: 'direct' });
    }
    return { keys: new Set(via.keys()), via };
  }, [fingerprint]);
}

function isVia(value: unknown): value is SelectedMcpServerVia {
  if (typeof value !== 'object' || value === null) return false;
  const via: Record<string, unknown> = { ...value };
  return (
    via.kind === 'direct' ||
    (via.kind === 'plugin' &&
      typeof via.marketplaceId === 'string' &&
      typeof via.pluginName === 'string' &&
      typeof via.pluginDisplayName === 'string')
  );
}

function withKey(keys: ReadonlySet<string>, key: string): ReadonlySet<string> {
  if (keys.has(key)) return keys;
  const next = new Set(keys);
  next.add(key);
  return next;
}

function withoutKey(
  keys: ReadonlySet<string>,
  key: string,
): ReadonlySet<string> {
  if (!keys.has(key)) return keys;
  const next = new Set(keys);
  next.delete(key);
  return next.size === 0 ? EMPTY_KEYS : next;
}

function without<T>(
  record: Readonly<Record<string, T>>,
  key: string,
): Readonly<Record<string, T>> {
  if (!(key in record)) return record;
  const next = { ...record };
  delete next[key];
  return next;
}

interface UseCoworkMcpServersArgs {
  /** Cloud scope only; a disabled hook never touches the catalog. */
  readonly enabled: boolean;
  /** Catalog memo key, shared with the composer picker when known. */
  readonly scope?: string;
  /**
   * The cloud workspace the catalog is scoped to (CAN-3458), matching the
   * composer picker's so a refresh from either lands in both. Omitted reads
   * the unscoped catalog.
   */
  readonly workspaceId?: string;
  /**
   * The active chat's (or the New Task draft's) plugin selection, as the
   * picker holds it: its direct MCP servers and those its plugins bring.
   * Absent or empty selects no row. Read live so a saved selection flips the
   * rows without a catalog reload.
   */
  readonly selections?: CoworkMcpSelections;
  /**
   * Where a sign-in whose popup the browser blocked returns to, e.g. a saved
   * New Task draft, or `'stay'` to keep the tab. The current location
   * otherwise.
   */
  readonly blockedPopupReturn?: () => AccountMcpBlockedPopupPlan | null;
}

interface CoworkMcpCatalog {
  /** The committed catalog, or null until the scope's first successful load. */
  readonly catalog: RemoteControlPluginCatalog | null;
  /** Account catalog rows, or null until the scope's first successful load. */
  readonly servers: readonly RemoteControlPluginCatalogMcpServer[] | null;
  readonly loading: boolean;
  /** Set by a failed load and cleared by the next committed one, from any surface. */
  readonly loadError: string | null;
  /** Version of the committed catalog the rows come from; 0 before the first. */
  readonly version: number;
  /** Resolves with whether the load produced a catalog; never rejects on a failed read. */
  readonly load: (forceRefresh: boolean) => Promise<boolean>;
}

/**
 * The catalog rows behind the rail, read through the shared per-scope store
 * so a refresh from the composer picker (an inline Connect) lands here too,
 * and a rail Disconnect lands in the picker. The failure is local: the store
 * only commits successes, so it is pinned to the version it was observed
 * against and stops showing once any consumer commits a newer catalog.
 */
function useCoworkMcpCatalog({
  enabled,
  scope,
  workspaceId,
}: UseCoworkMcpServersArgs): CoworkMcpCatalog {
  const snapshot = useCloudCapabilityCatalog(scope, enabled, workspaceId);
  const [failedVersion, setFailedVersion] = useState<number | null>(null);
  const load = useCallback(
    (forceRefresh: boolean): Promise<boolean> => {
      const fetchScope = {
        ...(scope === undefined ? {} : { scope }),
        ...(workspaceId === undefined ? {} : { workspaceId }),
      };
      const settle = ({
        seq,
        result,
      }: CloudCapabilityCatalogLoad): Promise<boolean> =>
        result.then((catalog) => {
          if (catalog !== null) {
            setFailedVersion(null);
            return true;
          }
          // A failure only describes the catalog if nothing newer has been
          // asked for since: a superseded load failing after a newer one
          // committed (the OAuth-return refresh landing before a stale
          // focus refresh fails) says nothing about the rows on screen.
          if (isCloudCapabilityCatalogLoadCurrent(scope, seq, workspaceId))
            setFailedVersion(
              getCloudCapabilityCatalogSnapshot(scope, workspaceId).version,
            );
          return false;
        });
      const started = startCloudCapabilityCatalogLoad({
        forceRefresh,
        ...fetchScope,
      });
      return started.result.then((catalog) =>
        // A non-null result that the store did not commit would leave the
        // card loading with nothing left to trigger a load, so it is a
        // retry, not a success. One forced attempt; its answer is final.
        catalog !== null &&
        getCloudCapabilityCatalogSnapshot(scope, workspaceId).catalog === null
          ? settle(
              startCloudCapabilityCatalogLoad({
                forceRefresh: true,
                ...fetchScope,
              }),
            )
          : settle(started),
      );
    },
    [scope, workspaceId],
  );
  useEffect(() => {
    if (!enabled) return;
    void load(false);
  }, [enabled, load]);
  const catalog = enabled ? snapshot.catalog : null;
  const servers = catalog?.mcpServers ?? null;
  // Keep the last good rows; the failure only shows when there is nothing
  // else to show.
  const loadError =
    enabled && failedVersion !== null && failedVersion === snapshot.version
      ? CATALOG_UNAVAILABLE
      : null;
  return {
    catalog,
    servers,
    loading: enabled && servers === null && loadError === null,
    loadError,
    version: snapshot.version,
    load,
  };
}

/** A row action or post-action reload failure, pinned to the catalog it described. */
interface RowActionError {
  readonly message: string;
  /** Catalog version when recorded; a newer commit makes it stale. */
  readonly version: number;
}

export interface CoworkMcpServersPresence {
  /**
   * The card has rows (servers the active chat selected), or a failure the
   * user should see (a load or a callback).
   */
  readonly hasContent: boolean;
  /** False until the first load settles; hold empty-state decisions until then. */
  readonly resolved: boolean;
}

/**
 * Presence-only view of the rail's MCP Servers card for hosts that decide on
 * rail emptiness while the card may be unmounted (the mobile toolbar button,
 * the grid auto-collapse). It ensures the load like the card does; the store
 * and the request cache make that one fetch, not two.
 */
/**
 * Turns on, by themselves, the chat's servers that need no sign-in
 * (REG-3030): there is no sign-in page, so no click is needed. Each server
 * and configuration gets one automatic start per page load, shared with a
 * start a click made, so a failure stays on its row with its error and
 * **Enable** rather than retrying. Servers that need sign-in or an endpoint
 * choice, desktop-only servers, connected ones and ones the user turned off
 * are never started.
 */
export function useCoworkMcpAutoStart(
  model: Pick<CoworkMcpServersModel, 'chatServers' | 'connect'>,
  enabled: boolean,
): void {
  const { chatServers, connect } = model;
  useEffect(() => {
    if (!enabled) return;
    for (const server of chatServers) {
      const {
        connectionRequiresAuth,
        connectionState,
        endpointChoiceRequired,
      } = server.target;
      if (
        connectionRequiresAuth !== false ||
        endpointChoiceRequired === true ||
        connectionState === 'connected' ||
        connectionState === 'desktop_only' ||
        !server.canConnect ||
        server.connectDisabled === true ||
        server.turnedOff
      )
        continue;
      if (claimMcpAutoStart(server.key)) connect(server);
    }
  }, [chatServers, connect, enabled]);
}

export function useCoworkMcpServersPresence(
  args: UseCoworkMcpServersArgs,
): CoworkMcpServersPresence {
  const catalog = useCoworkMcpCatalog(args);
  const selected = useSelectedServers(args.selections, catalog.catalog);
  // A callback failure the card would show above an empty list is content
  // too; with rows it changes nothing, and the card's own host refreshes.
  const callbackFailure = useMcpCatalogRefresh(args.enabled);
  // Only the chat's own servers are card content: the rest of the account's
  // servers live in Manage MCP servers, and the empty card's action never
  // holds the rail open by itself.
  const rowCount = useMemo(
    () =>
      coworkMcpChatServerItems(
        coworkMcpServerItems(catalog.servers ?? [], selected.keys),
      ).length,
    [catalog.servers, selected],
  );
  return useMemo(
    () => ({
      hasContent:
        rowCount > 0 ||
        catalog.loadError !== null ||
        (args.enabled && callbackFailure !== null),
      resolved: !catalog.loading,
    }),
    [
      args.enabled,
      callbackFailure,
      catalog.loadError,
      catalog.loading,
      rowCount,
    ],
  );
}

export function useCoworkMcpServers({
  enabled,
  scope,
  workspaceId,
  selections,
  blockedPopupReturn,
}: UseCoworkMcpServersArgs): CoworkMcpServersModel {
  const { catalog, servers, loading, loadError, version, load } =
    useCoworkMcpCatalog({
      enabled,
      ...(scope === undefined ? {} : { scope }),
      ...(workspaceId === undefined ? {} : { workspaceId }),
    });
  const selected = useSelectedServers(selections, catalog);
  // Per row: several rows can be disconnecting at once, and each must stay
  // pending until its own request settles.
  const [disconnectingKeys, setDisconnectingKeys] =
    useState<ReadonlySet<string>>(EMPTY_KEYS);
  const [togglingKeys, setTogglingKeys] =
    useState<ReadonlySet<string>>(EMPTY_KEYS);
  const [actionErrors, setActionErrors] = useState<
    Readonly<Record<string, RowActionError>>
  >({});
  // Pinned to the catalog version at the time of failure: any newer commit
  // (a later refresh from any surface) describes the row afresh and retires
  // the message without the user acting on the row.
  const failRow = useCallback(
    (key: string, message: string): void =>
      setActionErrors((current) => ({
        ...current,
        [key]: {
          message,
          version: getCloudCapabilityCatalogSnapshot(scope, workspaceId)
            .version,
        },
      })),
    [scope, workspaceId],
  );

  const refresh = useCallback(
    (): Promise<void> => load(true).then(() => undefined),
    [load],
  );
  // The failure and its dismissal both live in the shared callback store, so
  // acting on it here clears it for the other host and for a remounted card.
  const failure = useMcpCatalogRefresh(enabled, refresh);

  const items = useMemo(
    () => coworkMcpServerItems(servers ?? [], selected.keys, selected.via),
    [selected, servers],
  );
  const targets = useMemo(() => items.map((item) => item.target), [items]);
  // Shared rows: a sign-in the Plugins picker starts on add shows its pending
  // authorization and prompts on the strip or the Activity rail (REG-3030).
  const connection = useAccountMcpConnectionStart(targets, refresh, {
    shared: true,
    ...(blockedPopupReturn === undefined ? {} : { blockedPopupReturn }),
  });
  const failureRowKeys = useMemo((): readonly string[] => {
    if (failure === null) return [];
    if (failure.attemptId !== undefined)
      return items
        .filter(
          (item): boolean =>
            connection.stateFor(item.target).attemptId === failure.attemptId,
        )
        .map((item): string => item.key);
    // An old callback can name only a server. It belongs to a row only when
    // that server has one configuration; otherwise keep the failure global.
    const matches = items.filter(
      (item): boolean => item.target.serverKey === failure.serverKey,
    );
    const only = matches.length === 1 ? matches[0] : undefined;
    return only ? [only.key] : [];
  }, [connection, failure, items]);
  // A named attempt ends only its own wait. Unattributed callbacks never
  // cancel unrelated configurations or every row on the page.
  const {
    cancelAuthorization: cancelPending,
    endAttempt,
    stateFor: pendingStateFor,
  } = connection;
  // Only a new failure ends a wait; later renders must not.
  const endedWaitFor = useRef<McpCallbackFailure | null>(null);
  useEffect(() => {
    if (failure === null || endedWaitFor.current === failure) return;
    endedWaitFor.current = failure;
    if (failure.attemptId !== undefined) {
      endAttempt(failure.attemptId);
      return;
    }
    for (const item of items)
      if (
        failureRowKeys.includes(item.key) &&
        pendingStateFor(item.target).pending
      )
        cancelPending(item.key);
  }, [
    cancelPending,
    endAttempt,
    failure,
    failureRowKeys,
    items,
    pendingStateFor,
  ]);
  const itemsByKey = useMemo(
    () => new Map(items.map((item) => [item.key, item])),
    [items],
  );

  const connect = useCallback(
    (
      server: McpServersSectionItem,
      credentials?: AccountMcpStartCredentials,
    ): void => {
      const item = itemsByKey.get(server.key);
      // A row being disconnected keeps its pre-delete Reconnect until the
      // catalog confirms; starting a connection against it would race the
      // DELETE.
      if (item === undefined || disconnectingKeys.has(item.key)) return;
      setActionErrors((current) => without(current, item.key));
      if (
        failure !== null &&
        (failureRowKeys.length === 0 || failureRowKeys.includes(item.key))
      )
        dismissMcpCallbackFailure(failure);
      void connection.start(item.target, credentials);
    },
    [connection, disconnectingKeys, failure, failureRowKeys, itemsByKey],
  );

  const disconnect = useCallback(
    (server: McpServersSectionItem): void => {
      const item = itemsByKey.get(server.key);
      if (item === undefined || item.connectionId === undefined) return;
      const connectionId = item.connectionId;
      setDisconnectingKeys((current) => withKey(current, item.key));
      setActionErrors((current) => without(current, item.key));
      // Whatever a previous connect attempt left behind (its error, a token
      // draft, a pending authorization) describes a connection that is now
      // being removed; the disconnect's own outcome is what the row shows.
      connection.reset(item.key);
      const fail = (message: string): void => failRow(item.key, message);
      // The row stays pending until the catalog reflects the delete: between
      // the DELETE and the refresh it would otherwise read as a clickable
      // Connected row over a connection that no longer exists.
      void (async (): Promise<void> => {
        try {
          let deleted = false;
          try {
            const response = await fetchBackendUrl(
              `/cloud/mcp-connections/${encodeURIComponent(connectionId)}`,
              { method: 'DELETE' },
            );
            deleted = response.ok;
          } catch {
            deleted = false;
          }
          if (!deleted) {
            fail(DISCONNECT_FAILED);
            return;
          }
          // What it changes (the recommendation cues, CAN-8460) reads again.
          window.dispatchEvent(
            new Event(ACCOUNT_MCP_CONNECTIONS_CHANGED_EVENT),
          );
          // Load failures are hidden while rows exist, so a refresh that
          // does not land after a successful delete must say so on the row
          // rather than leave the stale Connected row enabled.
          let refreshed = false;
          try {
            refreshed = await load(true);
          } catch {
            refreshed = false;
          }
          if (!refreshed) fail(REFRESH_FAILED);
        } finally {
          setDisconnectingKeys((current) => withoutKey(current, item.key));
        }
      })();
    },
    [connection, failRow, itemsByKey, load],
  );

  /**
   * Turns the stored connection on or off for chats and agents. Its sign-in,
   * tool policy and settings stay as they are.
   */
  const setConnectionEnabled = useCallback(
    (item: CoworkMcpServerItem, enabled: boolean): void => {
      const connectionId = item.connectionId;
      if (connectionId === undefined) return;
      setTogglingKeys((current) => withKey(current, item.key));
      setActionErrors((current) => without(current, item.key));
      void (async (): Promise<void> => {
        try {
          try {
            await saveAccountMcpConnectionEnabled(connectionId, enabled);
          } catch {
            failRow(item.key, enabled ? TURN_ON_FAILED : TURN_OFF_FAILED);
            return;
          }
          let refreshed = false;
          try {
            refreshed = await load(true);
          } catch {
            refreshed = false;
          }
          if (!refreshed) failRow(item.key, REFRESH_FAILED);
        } finally {
          setTogglingKeys((current) => withoutKey(current, item.key));
        }
      })();
    },
    [failRow, load],
  );

  const turnOn = useCallback(
    (
      server: McpServersSectionItem,
      credentials?: AccountMcpStartCredentials,
    ): void => {
      const item = itemsByKey.get(server.key);
      if (item === undefined) return;
      // The start opens the sign-in tab, which a browser only allows from
      // the click itself, so it goes first.
      if (item.target.connectionState !== 'connected')
        connect(server, credentials);
      if (item.turnedOff) setConnectionEnabled(item, true);
    },
    [connect, itemsByKey, setConnectionEnabled],
  );

  const turnOff = useCallback(
    (server: McpServersSectionItem): void => {
      const item = itemsByKey.get(server.key);
      if (item !== undefined) setConnectionEnabled(item, false);
    },
    [itemsByKey, setConnectionEnabled],
  );

  const rowState = useCallback(
    (
      server: McpServersSectionItem,
    ): AccountMcpConnectionRowState | undefined => {
      const item = itemsByKey.get(server.key);
      return item === undefined ? undefined : connection.stateFor(item.target);
    },
    [connection, itemsByKey],
  );
  const rowError = useCallback(
    (server: McpServersSectionItem): McpConnectFailure | null => {
      // An action failure from the current catalog comes first; a stale
      // one (retired by a newer commit) falls through to the callback
      // failure the row may still carry.
      const entry = actionErrors[server.key];
      if (entry !== undefined && entry.version >= version)
        return { message: entry.message, code: null };
      return failure !== null && failureRowKeys.includes(server.key)
        ? mcpConnectFailure(failure.code)
        : null;
    },
    [actionErrors, failure, failureRowKeys, version],
  );

  const rows = useMemo(
    () =>
      items.map((item) => {
        const row = connection.stateFor(item.target);
        const disconnecting = disconnectingKeys.has(item.key);
        const toggling = togglingKeys.has(item.key);
        const connectDisabled = !row.canStart || disconnecting || toggling;
        if (!connectDisabled) return item;
        return {
          ...item,
          connectDisabled,
          ...(row.busy ? { connecting: true } : {}),
          ...(disconnecting ? { disconnecting: true } : {}),
          ...(toggling ? { toggling: true } : {}),
          ...(row.authorizationUrl === null
            ? {}
            : { signInUrl: row.authorizationUrl }),
        };
      }),
    [connection, disconnectingKeys, items, togglingKeys],
  );
  // First pending row, for the shared body's single-row prop; the per-row
  // `disconnecting` flag on each item is what actually drives every row.
  const disconnectingKey = useMemo(
    () => items.find((item) => disconnectingKeys.has(item.key))?.key ?? null,
    [disconnectingKeys, items],
  );
  const connectingKey = useMemo(
    () =>
      items.find((item) => connection.stateFor(item.target).busy)?.key ?? null,
    [connection, items],
  );
  const manageRows = useMemo(() => coworkMcpManageServerItems(rows), [rows]);
  const chatRows = useMemo(() => coworkMcpChatServerItems(rows), [rows]);
  const enabledCount = useMemo(
    () => chatRows.filter((item) => coworkMcpServerState(item).on).length,
    [chatRows],
  );
  const error = items.length === 0 ? loadError : null;
  const failureLabel = useMemo(
    () => (failure === null ? null : mcpConnectFailure(failure.code)),
    [failure],
  );
  const callbackError = failureRowKeys.length === 0 ? failureLabel : null;
  // A failure for a server the chat has not selected has no card row to sit
  // on, so the card shows it above its list.
  const chatCallbackError = chatRows.some((row) =>
    failureRowKeys.includes(row.key),
  )
    ? null
    : failureLabel;
  const { setBearerToken, setOAuthClient, setEndpoint, cancelAuthorization } =
    connection;

  return useMemo(
    () => ({
      servers: manageRows,
      chatServers: chatRows,
      enabledCount,
      loading,
      error,
      callbackError,
      chatCallbackError,
      connectingKey,
      disconnectingKey,
      connect,
      disconnect,
      turnOn,
      turnOff,
      rowState,
      rowError,
      setBearerToken,
      setOAuthClient,
      setEndpoint,
      cancelAuthorization,
      refresh,
      catalog,
    }),
    [
      callbackError,
      catalog,
      cancelAuthorization,
      chatCallbackError,
      chatRows,
      connect,
      connectingKey,
      disconnect,
      disconnectingKey,
      enabledCount,
      error,
      loading,
      manageRows,
      refresh,
      rowError,
      rowState,
      setBearerToken,
      setEndpoint,
      setOAuthClient,
      turnOff,
      turnOn,
    ],
  );
}
