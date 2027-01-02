import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import type { CuratedMcpServerEntry } from '@canopy/protocol/mcp-catalog';
import type {
  AccountMcpConnection,
  McpServerIndexEntry,
  McpServersIndexFile,
  McpServerStatusEntry,
} from '@canopy/execution-engine/types/mcp-servers';
import {
  accountMcpRowKey,
  accountMcpConnectionKey,
  accountMcpConfigurationKey,
  type AccountMcpErrorOperation,
} from '@/hooks/useAccountMcpActions';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import {
  ACCOUNT_MCP_ACTION_EVENT,
  isAccountMcpActionEventDetail,
  type AccountMcpActionEventDetail,
} from '@/lib/accountMcpEvents';
import { useCloudAccountAvailable } from '@/lib/cloud-account';
import { useNavigationStore } from '@/stores/navigationStore';
import { useSidebarPageHandoffStore } from '@/stores/sidebarPageHandoffStore';
import {
  accountMcpEditableCopy,
  customizeInForeground,
  resolveAccountMcpAction,
  type AccountMcpConnectTarget,
} from './accountMcpActionRequests';
import {
  accountMcpConnectStep,
  accountMcpUnavailableMessage,
} from './accountMcpConnectSteps';
import { loadSignedInAccountId } from './mcpManagementOperations';
import {
  useAccountMcpSignIn,
  type AccountMcpSignInTarget,
} from './useAccountMcpSignIn';
import { useMcpPromotion } from './useMcpPromotion';

const SIGN_IN_UNDERWAY = 'Finish the current login first.';
const CATALOG_LOADING =
  'The server catalog is still loading. Try again in a moment.';
const CATALOG_FAILED = "Couldn't load the server catalog. Try again.";

export type AccountMcpStartResult =
  | { readonly kind: 'accepted' }
  | { readonly kind: 'blocked'; readonly reason: string }
  | { readonly kind: 'unsupported'; readonly message: string };

export interface AccountMcpRowPending {
  readonly key: string;
  readonly cancel: () => void;
}

export interface AccountMcpDetailSignIn {
  readonly start: (connection: AccountMcpConnection) => AccountMcpStartResult;
  readonly isPending: (targetKey: string) => boolean;
  readonly isConnectingConnection: (
    connection: AccountMcpConnection,
  ) => boolean;
  readonly cancel: (targetKey: string) => void;
  readonly errorFor: (targetKey: string) => string | null;
  readonly errorOperationFor: (
    targetKey: string,
  ) => AccountMcpErrorOperation | null;
  readonly clearError: (targetKey: string) => void;
  readonly registerErrorClearer: (
    targetKey: string,
    clear: () => void,
  ) => () => void;
  readonly reportDetailPending: (keys: ReadonlySet<string>) => void;
}

export interface AccountMcpActionRequests {
  readonly connectRow: (row: McpServerIndexEntry) => AccountMcpStartResult;
  readonly pendingOf: (
    row: McpServerIndexEntry,
  ) => AccountMcpRowPending | undefined;
  readonly detailSignIn: AccountMcpDetailSignIn;
  readonly error: string | null;
  readonly errorCode: string | null;
  readonly dialogs: JSX.Element | null;
}

const EMPTY_KEYS: ReadonlySet<string> = new Set();

export function useAccountMcpActionRequests({
  servers,
  curatedEntries,
  statuses,
  loading,
  accountConnectionsAvailable,
  accountConnectionsUnavailableReason,
  refresh,
  mcpSurfaceInForeground,
  detailRowId,
  openDeviceEditor,
  openCloudEditor,
  clearSurfaceError,
}: {
  servers: readonly McpServerIndexEntry[];
  curatedEntries: readonly CuratedMcpServerEntry[];
  statuses: readonly McpServerStatusEntry[];
  loading: boolean;
  accountConnectionsAvailable: boolean | undefined;
  accountConnectionsUnavailableReason: McpServersIndexFile['accountConnectionsUnavailableReason'];
  refresh: () => Promise<void>;
  mcpSurfaceInForeground: boolean;
  detailRowId: string | null;
  openDeviceEditor: (serverId: string) => void;
  openCloudEditor: (connection: AccountMcpConnection) => void;
  clearSurfaceError?: () => void;
}): AccountMcpActionRequests {
  const cloudAccountAvailable = useCloudAccountAvailable();
  const enabled = cloudAccountAvailable && accountConnectionsAvailable === true;
  const canObserve =
    cloudAccountAvailable &&
    accountConnectionsUnavailableReason !== 'sign-in-required';
  const signIn = useAccountMcpSignIn(refresh, { enabled });
  const promotion = useMcpPromotion(signIn.actions, refresh);

  const pageInForeground = customizeInForeground({
    activePage: useNavigationStore((state) => state.activePage),
    settingsOpen: useNavigationStore((state) => state.settingsOpen),
    coversMainShell: useSidebarPageHandoffStore(
      (state) => state.coversMainShell,
    ),
  });
  const visible = pageInForeground && mcpSurfaceInForeground;

  const [refusal, setRefusal] = useState<string | null>(null);
  useEffect((): void => {
    if (accountConnectionsAvailable === true) setRefusal(null);
  }, [accountConnectionsAvailable]);
  const [failure, setFailure] = useState<{
    readonly key: string;
    readonly message: string;
    readonly operation: AccountMcpErrorOperation;
  } | null>(null);
  const reserved = useRef(new Set<string>());
  const [reservedKeys, setReservedKeys] =
    useState<ReadonlySet<string>>(EMPTY_KEYS);
  const disconnecting = useRef(new Set<string>());
  const disconnectingKeys = useRef(new Map<string, string>());
  const cancelling = useRef(new Map<string, string>());
  const requestGeneration = useRef(0);
  const detailPending = useRef<ReadonlySet<string>>(EMPTY_KEYS);
  const detailErrorClearers = useRef(new Map<string, () => void>());
  const registerErrorClearer = useCallback(
    (key: string, clear: () => void): (() => void) => {
      detailErrorClearers.current.set(key, clear);
      return (): void => {
        if (detailErrorClearers.current.get(key) === clear)
          detailErrorClearers.current.delete(key);
      };
    },
    [],
  );
  const providerHandled = (serverId: string): boolean =>
    statuses.find((status): boolean => status.serverId === serverId)
      ?.handler === 'provider';

  const unavailableMessage =
    accountConnectionsUnavailableReason === 'unavailable'
      ? 'Account MCP connections are unavailable.'
      : 'Log in to see account connections';

  const clearErrors = (key?: string): void => {
    clearSurfaceError?.();
    setRefusal(null);
    setFailure(null);
    promotion.clearError();
    signIn.clearError();
    if (key) detailErrorClearers.current.get(key)?.();
    else detailErrorClearers.current.forEach((clear): void => clear());
  };
  const cancel = (key: string): void => {
    clearErrors(key);
    const connection = servers.find(
      (row): boolean =>
        row.accountConnection !== undefined &&
        accountMcpConnectionKey(row.accountConnection) === key,
    )?.accountConnection;
    signIn.cancel(pendingKeyFor(key), connection?.id);
  };
  const pendingKeyFor = (key: string): string => {
    const connection = servers.find(
      (row): boolean =>
        row.accountConnection !== undefined &&
        accountMcpConnectionKey(row.accountConnection) === key,
    )?.accountConnection;
    return (
      (connection
        ? signIn.actions.pendingKeyForConnection(connection)
        : undefined) ?? key
    );
  };

  const reserve = (key: string): void => {
    reserved.current.add(key);
    setReservedKeys(new Set(reserved.current));
  };
  const release = (key: string): void => {
    reserved.current.delete(key);
    setReservedKeys(new Set(reserved.current));
  };
  const isPending = (key: string): boolean =>
    signIn.pending.has(pendingKeyFor(key)) ||
    reserved.current.has(pendingKeyFor(key)) ||
    promotion.isPending(key) ||
    Array.from(disconnectingKeys.current.values()).includes(key) ||
    detailPending.current.has(key);
  const startingAnother = (): boolean =>
    signIn.setupOpen ||
    Array.from(reserved.current).some(
      (key): boolean => !signIn.pending.has(key),
    );

  const startSignIn = (
    target: AccountMcpSignInTarget,
    key: string,
    entry: CuratedMcpServerEntry | undefined,
  ): AccountMcpStartResult => {
    if (!enabled) return { kind: 'unsupported', message: unavailableMessage };
    if (target.connection?.status === 'PENDING' || isPending(key))
      return { kind: 'blocked', reason: SIGN_IN_UNDERWAY };
    if (signIn.waitsForCatalog(target)) {
      if (signIn.catalogFailed) {
        signIn.retryCatalog();
        return { kind: 'blocked', reason: CATALOG_FAILED };
      }
      return { kind: 'blocked', reason: CATALOG_LOADING };
    }
    if (
      accountMcpConnectStep({
        ...(entry ? { entry } : {}),
        ...(target.connection ? { connection: target.connection } : {}),
        ...(target.curatedKey ? { curatedKey: target.curatedKey } : {}),
      }).kind === 'unavailable'
    )
      return {
        kind: 'unsupported',
        message: accountMcpUnavailableMessage(entry),
      };
    if (startingAnother()) return { kind: 'blocked', reason: SIGN_IN_UNDERWAY };
    reserve(key);
    const generation = requestGeneration.current;
    clearErrors(key);
    signIn.connect(target, {
      pendingKey: key,
      onSettled: (outcome): void => {
        if (generation !== requestGeneration.current) return;
        release(key);
        if (outcome.kind === 'failed' && outcome.message !== null)
          setFailure({ key, message: outcome.message, operation: 'connect' });
      },
    });
    return { kind: 'accepted' };
  };

  const startTarget = (
    target: AccountMcpConnectTarget,
  ): AccountMcpStartResult => {
    const { row, entry } = target;
    if (!row)
      return startSignIn(
        { curatedKey: entry.key },
        accountMcpConfigurationKey(entry.key),
        entry,
      );
    const connection = row.accountConnection;
    const key = accountMcpRowKey(row);
    if (!key)
      return {
        kind: 'unsupported',
        message: accountMcpUnavailableMessage(entry),
      };
    return startSignIn(
      {
        ...(connection ? { connection } : {}),
        ...(row.curatedKey ? { curatedKey: row.curatedKey } : {}),
      },
      key,
      entry,
    );
  };

  const entryOf = (
    key: string | undefined,
  ): CuratedMcpServerEntry | undefined =>
    curatedEntries.find((catalog): boolean => catalog.key === key);

  const connectRow = (row: McpServerIndexEntry): AccountMcpStartResult => {
    const entry = entryOf(row.curatedKey ?? row.accountConnection?.serverKey);
    return startTarget({ row, ...(entry ? { entry } : {}) });
  };

  const startConnection = (
    connection: AccountMcpConnection,
  ): AccountMcpStartResult => {
    const row = servers.find(
      (candidate): boolean => candidate.accountConnection?.id === connection.id,
    );
    return startSignIn(
      {
        connection,
        ...(row?.curatedKey ? { curatedKey: row.curatedKey } : {}),
      },
      accountMcpConnectionKey(connection),
      entryOf(connection.serverKey),
    );
  };

  const openEditor = (row: McpServerIndexEntry): void => {
    const copy = accountMcpEditableCopy(row);
    if (copy) openDeviceEditor(copy.id);
    else if (row.accountConnection) openCloudEditor(row.accountConnection);
  };

  const refuse = (
    detail: AccountMcpActionEventDetail,
    message: string,
  ): void => {
    setRefusal(message);
    detail.refuse?.(message);
  };

  const disconnect = (connectionId: string): void => {
    if (disconnecting.current.has(connectionId)) return;
    const generation = requestGeneration.current;
    disconnecting.current.add(connectionId);
    const key = accountMcpConnectionKey({ id: connectionId });
    clearErrors(key);
    if (key) disconnectingKeys.current.set(connectionId, key);
    void signIn.actions
      .disconnect(connectionId, (message): void => {
        if (key && generation === requestGeneration.current)
          setFailure({ key, message, operation: 'disconnect' });
      })
      .finally((): void => {
        if (generation === requestGeneration.current) {
          disconnecting.current.delete(connectionId);
          disconnectingKeys.current.delete(connectionId);
        }
      });
  };

  const handleEvent = (event: Event): void => {
    if (!(event instanceof CustomEvent)) return;
    const detail: unknown = event.detail;
    if (!isAccountMcpActionEventDetail(detail)) return;
    const navigation = useNavigationStore.getState();
    const foreground = customizeInForeground({
      activePage: navigation.activePage,
      settingsOpen: navigation.settingsOpen,
      coversMainShell: useSidebarPageHandoffStore.getState().coversMainShell,
    });
    if (!cloudAccountAvailable || !foreground || !mcpSurfaceInForeground)
      return;
    if (accountConnectionsAvailable === false) {
      refuse(detail, unavailableMessage);
      return;
    }
    if (accountConnectionsAvailable !== true || loading) return;
    const resolution = resolveAccountMcpAction({
      operation: detail.operation,
      serverId: detail.serverId,
      servers,
      curatedEntries,
      providerHandled,
    });
    switch (resolution.kind) {
      case 'ignore':
        return;
      case 'refuse':
        refuse(detail, resolution.message);
        return;
      case 'edit':
        clearErrors(accountMcpRowKey(resolution.row) ?? resolution.row.id);
        openEditor(resolution.row);
        detail.acknowledge();
        return;
      case 'disconnect': {
        const { connectionId } = resolution;
        const targetKey = accountMcpConnectionKey({ id: connectionId });
        if (
          disconnecting.current.has(connectionId) ||
          detailPending.current.has(targetKey)
        )
          return;
        const connection = servers.find(
          (row): boolean => row.accountConnection?.id === connectionId,
        )?.accountConnection;
        const flowKey = connection
          ? signIn.actions.pendingKeyForConnection(connection)
          : undefined;
        if (flowKey) {
          disconnecting.current.add(connectionId);
          disconnectingKeys.current.set(connectionId, targetKey);
          cancelling.current.set(flowKey, connectionId);
          cancel(targetKey);
        } else {
          if (reserved.current.has(targetKey)) cancel(targetKey);
          disconnect(connectionId);
        }
        detail.acknowledge();
        return;
      }
      case 'promote':
        if (isPending(resolution.row.id) || !promotion.request(resolution.row))
          return;
        clearErrors(resolution.row.id);
        detail.acknowledge();
        return;
      case 'connect': {
        const result = startTarget(resolution.target);
        if (result.kind === 'accepted') detail.acknowledge();
        else if (result.kind === 'unsupported') refuse(detail, result.message);
        return;
      }
    }
  };
  const handleEventRef = useRef(handleEvent);
  handleEventRef.current = handleEvent;
  useEffect((): (() => void) => {
    const listener = (event: Event): void => handleEventRef.current(event);
    window.addEventListener(ACCOUNT_MCP_ACTION_EVENT, listener);
    return (): void =>
      window.removeEventListener(ACCOUNT_MCP_ACTION_EVENT, listener);
  }, []);

  const invalidateRef = useRef((): void => undefined);
  invalidateRef.current = (): void => {
    requestGeneration.current += 1;
    signIn.stopObserving();
    promotion.invalidate();
    reserved.current.clear();
    disconnecting.current.clear();
    disconnectingKeys.current.clear();
    cancelling.current.clear();
    detailPending.current = EMPTY_KEYS;
    setReservedKeys(EMPTY_KEYS);
    clearErrors();
  };
  useEffect((): void => {
    for (const [key, id] of cancelling.current) {
      const revokeFailed =
        signIn.actions.errorOperation === 'disconnect' &&
        signIn.actions.errorKey === accountMcpConnectionKey({ id });
      if (
        !revokeFailed &&
        (signIn.pending.has(key) || reserved.current.has(key))
      )
        continue;
      cancelling.current.delete(key);
      disconnecting.current.delete(id);
      disconnectingKeys.current.delete(id);
    }
  }, [
    signIn.pending,
    reservedKeys,
    signIn.actions.errorOperation,
    signIn.actions.errorKey,
  ]);
  const wasObserving = useRef(canObserve);
  useEffect((): void => {
    if (wasObserving.current && !canObserve) invalidateRef.current();
    wasObserving.current = canObserve;
  }, [canObserve]);
  useEffect((): (() => void) | undefined => {
    if (!canObserve) return undefined;
    let current = true;
    let known: string | undefined;
    let initialized = false;
    let readGeneration = 0;
    const read = (authChanged = false): void => {
      const generation = ++readGeneration;
      if (authChanged && !initialized) invalidateRef.current();
      void loadSignedInAccountId().then((accountId): void => {
        if (!current || generation !== readGeneration) return;
        if (initialized && accountId !== known) invalidateRef.current();
        known = accountId;
        initialized = true;
      });
    };
    read();
    const unsubscribe = window.mcpServers?.onAuthChanged?.((): void =>
      read(true),
    );
    return (): void => {
      current = false;
      unsubscribe?.();
    };
  }, [canObserve]);

  useCurrentUiStateReporter(
    'mcp.accountConnections.plugins',
    cloudAccountAvailable && visible
      ? {
          available: accountConnectionsAvailable === true,
          loading,
          setupOpen: signIn.setupOpen || promotion.tokenPromptOpen,
          detailsOpen: detailRowId !== null,
          promoteDialogOpen: promotion.dialogOpen,
          detailsRowId: detailRowId,
          pendingCount: signIn.actions.pendingCount,
          rows: servers.slice(0, 50).map((row) => ({
            id: row.accountConnection?.id ?? row.id,
            serverKey:
              row.accountConnection?.serverKey ?? row.curatedKey ?? null,
            status: row.accountConnection?.status ?? null,
          })),
        }
      : null,
  );

  const pageIsPending = (key: string): boolean =>
    signIn.pending.has(pendingKeyFor(key)) ||
    reserved.current.has(pendingKeyFor(key)) ||
    Array.from(disconnectingKeys.current.values()).includes(key) ||
    promotion.isPending(key);
  const latest = useRef({
    connectRow,
    startConnection,
    cancel,
    clearErrors,
    disconnect,
    isPending: pageIsPending,
  });
  latest.current = {
    connectRow,
    startConnection,
    cancel,
    clearErrors,
    disconnect,
    isPending: pageIsPending,
  };
  const stableConnectRow = useCallback(
    (row: McpServerIndexEntry): AccountMcpStartResult =>
      latest.current.connectRow(row),
    [],
  );
  const pendingKeys = signIn.pending;
  const pendingKeyForConnection = signIn.actions.pendingKeyForConnection;
  const pendingOf = useCallback(
    (row: McpServerIndexEntry): AccountMcpRowPending | undefined => {
      const key = accountMcpRowKey(row);
      const connection = row.accountConnection;
      const flowKey = connection
        ? pendingKeyForConnection(connection)
        : undefined;
      if (key && flowKey)
        return { key, cancel: (): void => latest.current.cancel(key) };
      if (key && (pendingKeys.has(key) || reservedKeys.has(key)))
        return { key, cancel: (): void => latest.current.cancel(key) };
      return key && connection?.status === 'PENDING'
        ? { key, cancel: (): void => latest.current.disconnect(connection.id) }
        : undefined;
    },
    [pendingKeys, reservedKeys, pendingKeyForConnection],
  );
  const reportDetailPending = useCallback((keys: ReadonlySet<string>): void => {
    detailPending.current = keys;
  }, []);
  const promotionErrorFor = promotion.errorFor;
  const actionErrorFor = signIn.actions.errorFor;
  const actionErrorOperation = signIn.actions.errorOperation;
  const isConnectingConnection = signIn.actions.isConnectingConnection;
  const configurationKeyFor = (targetKey: string): string => {
    const connection = servers.find(
      (row): boolean =>
        row.accountConnection !== undefined &&
        accountMcpConnectionKey(row.accountConnection) === targetKey,
    )?.accountConnection;
    return connection
      ? accountMcpConfigurationKey(connection.serverKey, connection.configId)
      : targetKey;
  };
  const detailSignIn = useMemo(
    (): AccountMcpDetailSignIn => ({
      start: (connection): AccountMcpStartResult =>
        latest.current.startConnection(connection),
      isPending: (targetKey): boolean => latest.current.isPending(targetKey),
      isConnectingConnection,
      cancel: (targetKey): void => latest.current.cancel(targetKey),
      clearError: (targetKey): void => latest.current.clearErrors(targetKey),
      registerErrorClearer,
      errorFor: (targetKey): string | null =>
        failure?.key === targetKey ||
        failure?.key === configurationKeyFor(targetKey)
          ? failure.message
          : (promotionErrorFor(targetKey) ??
            actionErrorFor(targetKey) ??
            actionErrorFor(configurationKeyFor(targetKey))),
      errorOperationFor: (targetKey): AccountMcpErrorOperation | null =>
        failure?.key === targetKey ||
        failure?.key === configurationKeyFor(targetKey)
          ? failure.operation
          : promotionErrorFor(targetKey)
            ? 'promote'
            : actionErrorFor(targetKey) !== null ||
                actionErrorFor(configurationKeyFor(targetKey)) !== null
              ? actionErrorOperation
              : null,
      reportDetailPending,
    }),
    [
      failure,
      configurationKeyFor,
      actionErrorFor,
      isConnectingConnection,
      actionErrorOperation,
      pendingKeys,
      promotionErrorFor,
      reportDetailPending,
      reservedKeys,
      registerErrorClearer,
    ],
  );

  const shownError = refusal ?? promotion.error ?? signIn.error;
  return {
    connectRow: stableConnectRow,
    pendingOf,
    detailSignIn,
    error: shownError,
    errorCode:
      refusal === null && promotion.error === null ? signIn.errorCode : null,
    dialogs: pageInForeground ? (
      <>
        {signIn.dialogs}
        {promotion.dialogs}
      </>
    ) : null,
  };
}
