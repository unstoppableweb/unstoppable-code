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

export interface CoworkMcpServerItem extends McpServersSectionItem {
  readonly target: AccountMcpConnectionTarget;
  readonly connectionId?: string;
  readonly description: string;
  readonly turnedOff: boolean;
  readonly endpoint?: CuratedMcpUrlOption;
  readonly toggling?: boolean;
  readonly via?: SelectedMcpServerVia;
}

export interface CoworkMcpServerRef {
  readonly serverId: string;
  readonly configId: string;
}

export type CoworkMcpSelections = Pick<
  RemoteControlChatTabPluginSelections,
  'pluginRefs' | 'mcpServerRefs'
>;

export interface CoworkMcpServersModel {
  readonly servers: readonly CoworkMcpServerItem[];
  readonly chatServers: readonly CoworkMcpServerItem[];
  readonly enabledCount: number;
  readonly loading: boolean;
  readonly error: string | null;
  readonly callbackError: McpConnectFailure | null;
  readonly chatCallbackError: McpConnectFailure | null;
  readonly connectingKey: string | null;
  readonly disconnectingKey: string | null;
  readonly connect: (
    server: McpServersSectionItem,
    credentials?: AccountMcpStartCredentials,
  ) => void;
  readonly disconnect: (server: McpServersSectionItem) => void;
  readonly turnOn: (
    server: McpServersSectionItem,
    credentials?: AccountMcpStartCredentials,
  ) => void;
  readonly turnOff: (server: McpServersSectionItem) => void;
  readonly rowState: (
    server: McpServersSectionItem,
  ) => AccountMcpConnectionRowState | undefined;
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
  readonly catalog: RemoteControlPluginCatalog | null;
}

export const COWORK_MCP_SERVERS_EMPTY_LABEL = 'No MCP servers in this chat.';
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

function storedEndpoint(
  server: RemoteControlPluginCatalogMcpServer,
): CuratedMcpUrlOption | null {
  if ((server.urlOptions?.length ?? 0) < 2 || server.connectionId === undefined)
    return null;
  const plan = accountMcpEndpointPlan(server.urlOptions, server);
  return plan.kind === 'fixed' ? plan.option : null;
}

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
  readonly enabled: boolean;
  readonly scope?: string;
  readonly workspaceId?: string;
  readonly selections?: CoworkMcpSelections;
  readonly blockedPopupReturn?: () => AccountMcpBlockedPopupPlan | null;
}

interface CoworkMcpCatalog {
  readonly catalog: RemoteControlPluginCatalog | null;
  readonly servers: readonly RemoteControlPluginCatalogMcpServer[] | null;
  readonly loading: boolean;
  readonly loadError: string | null;
  readonly version: number;
  readonly load: (forceRefresh: boolean) => Promise<boolean>;
}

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

interface RowActionError {
  readonly message: string;
  readonly version: number;
}

export interface CoworkMcpServersPresence {
  readonly hasContent: boolean;
  readonly resolved: boolean;
}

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
  const callbackFailure = useMcpCatalogRefresh(args.enabled);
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
  const [disconnectingKeys, setDisconnectingKeys] =
    useState<ReadonlySet<string>>(EMPTY_KEYS);
  const [togglingKeys, setTogglingKeys] =
    useState<ReadonlySet<string>>(EMPTY_KEYS);
  const [actionErrors, setActionErrors] = useState<
    Readonly<Record<string, RowActionError>>
  >({});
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
  const failure = useMcpCatalogRefresh(enabled, refresh);

  const items = useMemo(
    () => coworkMcpServerItems(servers ?? [], selected.keys, selected.via),
    [selected, servers],
  );
  const targets = useMemo(() => items.map((item) => item.target), [items]);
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
    const matches = items.filter(
      (item): boolean => item.target.serverKey === failure.serverKey,
    );
    const only = matches.length === 1 ? matches[0] : undefined;
    return only ? [only.key] : [];
  }, [connection, failure, items]);
  const {
    cancelAuthorization: cancelPending,
    endAttempt,
    stateFor: pendingStateFor,
  } = connection;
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
      connection.reset(item.key);
      const fail = (message: string): void => failRow(item.key, message);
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
          window.dispatchEvent(
            new Event(ACCOUNT_MCP_CONNECTIONS_CHANGED_EVENT),
          );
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
