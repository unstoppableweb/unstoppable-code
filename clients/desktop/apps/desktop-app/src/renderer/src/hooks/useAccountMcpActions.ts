import {
  ACCOUNT_MCP_CLIENT_CREDENTIALS_REQUIRED,
  ACCOUNT_MCP_ENDPOINT_REQUIRED,
  ACCOUNT_MCP_SIGN_IN_UNAVAILABLE,
  type AccountMcpClientSetup,
  type AccountMcpOAuthClientCredentials,
} from '@canopy/protocol/mcp-servers';
import { customAccountMcpPromotable } from '@canopy/ui-app/capability';
import {
  mcpConnectErrorMessage,
  mcpSignInUnavailableMessage,
} from '@canopy/ui-shared/lib';
import { useRef, useState } from 'react';
import { noteAccountMcpConnectedHere } from '@/lib/accountMcpConnectedHere';
import { resolveIpcOperationFailure } from '@/lib/ipc-operation-failure';
import {
  removeCancelledConnection,
  type CancelledRemovalState,
} from '../../../shared/account-mcp-cancel-cleanup';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  AccountMcpConnectionError,
  type AccountMcpConnectionErrorCode,
  type AccountMcpConnectionErrorDetails,
} from '@canopy/execution-engine/types/mcp-servers';
import type {
  AccountMcpConnectionSummary,
  AccountMcpSecretSource,
  McpServerIndexEntry,
  StartAccountMcpConnectionRequest,
  StartAccountMcpConnectionResponse,
} from '@canopy/execution-engine/types/mcp-servers';
import type { SecretValueInput } from '@canopy/execution-engine/types/stored-secrets';
import { desktopMcpSignInPlacements } from '@/lib/mcpSignInPlacement';

const REOPEN_ENDED = 'That login has ended. Log in again.';
const REOPEN_FAILED = "Couldn't open the login page. Try again.";

interface PendingConnection {
  readonly done: Promise<void>;
  readonly serverKey: string | undefined;
  readonly configId: string;
  id?: string;
  cancelledConnectionId?: string;
  cancelled: boolean;
  observing: boolean;
  readonly discard: boolean;
  readonly discardNamedRowOnly: boolean;
  accountId?: string;
  releasePromise?: Promise<void>;
  readonly oauthClient?: AccountMcpOAuthClientCredentials;
  readonly endpointUrl?: string;
  reopens: number;
  reopening?: Promise<void>;
  readonly written: Promise<void>;
  discardReports: number;
  readonly cancelledRemoval: CancelledRemovalState;
}
interface UnboundCustomStart {
  readonly customUrl: string;
  readonly accountId: string | undefined;
  readonly knownIds: ReadonlySet<string>;
  readonly result: StartAccountMcpConnectionResponse;
}
export type AccountMcpErrorOperation = 'connect' | 'disconnect' | 'promote';
export interface AccountMcpConnectOptions {
  errorOperation?: 'connect' | 'promote';
  bearerToken?: SecretValueInput;
  endpointUrl?: string;
  oauthClient?: AccountMcpOAuthClientCredentials;
  expectedAccountId?: string;
  customUrl?: string;
  displayName?: string;
  label?: string;
  discardOnAbandon?: boolean;
  discardNamedRowOnly?: boolean;
  headers?: Record<string, SecretValueInput>;
  secretSource?: AccountMcpSecretSource;
  pendingKey?: string;
  placementAttemptId?: string;
  onFailure?: (message: string) => void;
  onOAuthClientRequired?: (clientSetup?: AccountMcpClientSetup) => void;
  onEndpointRequired?: () => void;
  onDeviceSignInRequired?: () => void;
  onStarted?: (connection: AccountMcpConnectionSummary) => Promise<void>;
  onCancelled?: (connection: AccountMcpConnectionSummary) => Promise<void>;
  onConnected?: (connection: AccountMcpConnectionSummary) => Promise<void>;
  browser?: 'embedded';
  onAuthorizing?: (embeddedUrl: string | undefined) => void;
  onOutcome?: (outcome: AccountMcpConnectOutcome) => void;
}
export type AccountMcpConnectOutcome =
  | { kind: 'connected'; connection: AccountMcpConnectionSummary }
  | { kind: 'cancelled' }
  | { kind: 'recovering' }
  | { kind: 'failed'; message: string | null };
export interface AccountMcpActions {
  stopObserving: () => void;
  pending: ReadonlySet<string>;
  pendingCount: number;
  pendingKeyForConnection: (
    connection: Pick<
      AccountMcpConnectionSummary,
      'id' | 'serverKey' | 'configId'
    >,
  ) => string | undefined;
  reopen: (
    connection: Pick<
      AccountMcpConnectionSummary,
      'id' | 'serverKey' | 'configId'
    >,
  ) => Promise<string | null>;
  written: (targetKey: string) => Promise<void>;
  isConnectingConnection: (
    connection: Pick<
      AccountMcpConnectionSummary,
      'id' | 'serverKey' | 'configId'
    >,
  ) => boolean;
  error: string | null;
  errorKey: string | null;
  errorFor: (targetKey: string) => string | null;
  errorOperation: AccountMcpErrorOperation | null;
  errorCode: string | null;
  clearError: () => void;
  connect: (
    serverKey?: string,
    configId?: string,
    options?: AccountMcpConnectOptions,
  ) => Promise<AccountMcpConnectionErrorCode | undefined>;
  cancel: (targetKey: string, knownConnectionId?: string) => Promise<boolean>;
  disconnect: (
    id: string,
    onFailure?: (message: string) => void,
  ) => Promise<void>;
}

export function accountMcpConnectionKey(
  connection: Pick<AccountMcpConnectionSummary, 'id'>,
): string {
  return `connection:${connection.id}`;
}

export function accountMcpConfigurationKey(
  serverKey: string,
  configId = 'default',
): string {
  return `configuration:${JSON.stringify([serverKey, configId])}`;
}

export function accountMcpRowKey(row: McpServerIndexEntry): string | undefined {
  return row.accountConnection
    ? accountMcpConnectionKey(row.accountConnection)
    : row.curatedKey || customAccountMcpPromotable(row)
      ? row.id
      : undefined;
}

function startRecovery(
  code: AccountMcpConnectionErrorCode | undefined,
  details: AccountMcpConnectionErrorDetails,
  options: AccountMcpConnectOptions,
): (() => void) | undefined {
  const { onOAuthClientRequired, onEndpointRequired, onDeviceSignInRequired } =
    options;
  if (code === 'oauth-client-required' && onOAuthClientRequired)
    return (): void => onOAuthClientRequired(details.clientSetup);
  if (
    code === 'connect-refused' &&
    details.serverCode === ACCOUNT_MCP_ENDPOINT_REQUIRED &&
    onEndpointRequired
  )
    return onEndpointRequired;
  if (
    code === 'connect-refused' &&
    details.serverCode === ACCOUNT_MCP_SIGN_IN_UNAVAILABLE &&
    details.desktopSignIn === true &&
    onDeviceSignInRequired
  )
    return onDeviceSignInRequired;
  return undefined;
}

export function useAccountMcpActions(
  refresh: () => Promise<void>,
): AccountMcpActions {
  const flows = useRef(new Map<string, PendingConnection>());
  const unbound = useRef(new Map<string, UnboundCustomStart>());
  const observationRevision = useRef(0);
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [failure, setFailure] = useState<{
    message: string;
    code: string | null;
    key: string | null;
    connectionKey: string | null;
    operation: AccountMcpErrorOperation;
  } | null>(null);
  const setError = (
    message: string | null,
    code: string | null = null,
    key: string | null = null,
    operation: AccountMcpErrorOperation = 'connect',
    connectionKey: string | null = null,
  ): void =>
    setFailure(
      message === null
        ? null
        : { message, code, key, connectionKey, operation },
    );
  const updatePending = (): void => setPending(new Set(flows.current.keys()));
  const signOut = async (
    id: string,
    onFailure?: (message: string) => void,
  ): Promise<boolean> => {
    const revision = observationRevision.current;
    setError(null);
    let signedOut = false;
    try {
      await window.mcpServers.disconnectAccountConnection(id);
      signedOut = true;
      if (revision !== observationRevision.current) return true;
      await refresh();
    } catch {
      if (revision === observationRevision.current) {
        const message = 'Could not disconnect. Try again.';
        setError(message, null, accountMcpConnectionKey({ id }), 'disconnect');
        onFailure?.(message);
      }
    }
    return signedOut;
  };
  const disconnect = async (
    id: string,
    onFailure?: (message: string) => void,
  ): Promise<void> => {
    await signOut(id, onFailure);
  };
  const revoke = (flow: PendingConnection, id: string): Promise<void> =>
    flow.cancelled
      ? (async (): Promise<void> => {
          if (!(await signOut(id))) flow.releasePromise = undefined;
        })()
      : window.mcpServers.disconnectAccountConnection(id).catch((): void => {});
  const discard = async (
    flow: PendingConnection,
    knownId: string | undefined,
  ): Promise<void> => {
    let id = knownId;
    if (flow.discardNamedRowOnly) {
      if (id === undefined || flow.accountId === undefined) return;
      let active: string | undefined;
      try {
        active = (await window.api?.loadCanopyCloudAccount?.())?.account?.id;
      } catch (error) {
        reportClientAppError(error);
        flow.discardReports += 1;
        return;
      }
      if (active !== flow.accountId) return;
    }
    if (id === undefined) {
      try {
        id = (await window.mcpServers.listAccountConnections()).find(
          (candidate): boolean =>
            candidate.serverKey === flow.serverKey &&
            candidate.configId === flow.configId,
        )?.id;
      } catch (error) {
        reportClientAppError(error);
        flow.discardReports += 1;
      }
      if (id === undefined) return;
    }
    if (!flow.cancelled) {
      try {
        await window.mcpServers.removeAccountConnection(id, {
          unlessConnected: true,
        });
        return;
      } catch (error) {
        reportClientAppError(error);
        flow.discardReports += 1;
      }
      if (!flow.cancelled) return;
      flow.cancelledRemoval.uncertainRemovalId = id;
    }
    const removedId = id;
    const cleanup = await removeCancelledConnection(
      removedId,
      flow.cancelledRemoval,
      {
        remove: async (): Promise<void> => {
          await window.mcpServers.removeAccountConnection(removedId, undefined);
        },
        failure: (error) => {
          reportClientAppError(error);
          flow.discardReports += 1;
          return resolveIpcOperationFailure(error);
        },
        list: () => window.mcpServers.listAccountConnections(),
        disconnect: async (): Promise<void> => {
          if (!(await signOut(removedId)))
            throw new Error('Could not disconnect.');
        },
      },
    );
    if (cleanup === 'unresolved') flow.releasePromise = undefined;
  };
  const release = async (flow: PendingConnection): Promise<void> => {
    const id = flow.id ?? flow.cancelledConnectionId;
    if (flow.discard) flow.releasePromise ??= discard(flow, id);
    else if (id) flow.releasePromise ??= revoke(flow, id);
    await flow.releasePromise;
  };
  const connect = async (
    serverKey?: string,
    configId = 'default',
    options: AccountMcpConnectOptions = {},
  ): Promise<AccountMcpConnectionErrorCode | undefined> => {
    const startedAt = Date.now();
    const revision = observationRevision.current;
    const target = serverKey ?? options.customUrl;
    const key =
      options.pendingKey ??
      (target ? accountMcpConfigurationKey(target, configId) : undefined);
    let outcome: AccountMcpConnectOutcome | null = null;

    const report = (next: AccountMcpConnectOutcome): void => {
      if (outcome || flow.observing === false) return;
      outcome = next;
      options.onOutcome?.(next);
    };
    const existing = (): PendingConnection | undefined =>
      (key ? flows.current.get(key) : undefined) ??
      (serverKey
        ? Array.from(flows.current.values()).find(
            (candidate): boolean =>
              candidate.serverKey === serverKey &&
              candidate.configId === configId,
          )
        : undefined);
    const previous = existing();
    if (previous?.cancelled) await previous.done;
    if (revision !== observationRevision.current) return undefined;
    if (!key || (!serverKey && !options.customUrl) || existing()) {
      options.onOutcome?.({ kind: 'failed', message: null });
      return undefined;
    }
    if (serverKey)
      desktopMcpSignInPlacements.noteSignInStart({
        serverKey,
        configId,
        attemptId: options.placementAttemptId ?? null,
      });
    let finish: () => void = (): void => undefined;
    let wrote: () => void = (): void => undefined;
    const written = new Promise<void>((resolve) => {
      wrote = resolve;
    });
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const flow: PendingConnection = {
      cancelled: false,
      observing: true,
      discardReports: 0,
      cancelledRemoval: {},
      done,
      serverKey,
      configId: configId ?? 'default',
      discard: options.discardOnAbandon === true,
      discardNamedRowOnly: options.discardNamedRowOnly === true,
      ...(options.oauthClient ? { oauthClient: options.oauthClient } : {}),
      ...(options.endpointUrl ? { endpointUrl: options.endpointUrl } : {}),
      reopens: 0,
      written,
    };
    const keys = [key];
    flows.current.set(key, flow);
    updatePending();
    setError(null);
    let started: AccountMcpConnectionSummary | undefined;
    const rollBack = async (): Promise<undefined> => {
      if (started) {
        try {
          await options.onCancelled?.(started);
        } catch {}
      }
      await release(flow);
      return undefined;
    };
    try {
      const currentAccountId = (await window.api?.loadCanopyCloudAccount?.())
        ?.account?.id;
      if (
        options.expectedAccountId !== undefined &&
        options.expectedAccountId !== currentAccountId
      )
        throw new AccountMcpConnectionError('account-changed');
      if (!flow.observing) return undefined;
      if (flow.cancelled) return await rollBack();
      const expectedAccountId = options.expectedAccountId ?? currentAccountId;
      flow.accountId = expectedAccountId;
      const credentials = {
        configId,
        ...(options.label ? { label: options.label } : {}),
        ...(options.bearerToken ? { bearerToken: options.bearerToken } : {}),
        ...(options.secretSource ? { secretSource: options.secretSource } : {}),
        ...(options.oauthClient ? { oauthClient: options.oauthClient } : {}),
        ...(expectedAccountId ? { expectedAccountId } : {}),
        ...(options.browser ? { browser: options.browser } : {}),
      };
      const customUrl = serverKey ? undefined : options.customUrl;
      const kept = customUrl ? unbound.current.get(key) : undefined;
      const resumed =
        kept &&
        kept.customUrl === customUrl &&
        kept.accountId === expectedAccountId
          ? kept
          : undefined;
      const knownIds =
        resumed?.knownIds ??
        (customUrl
          ? new Set(
              (await window.mcpServers.listAccountConnections()).map(
                (connection): string => connection.id,
              ),
            )
          : undefined);
      const request: StartAccountMcpConnectionRequest = serverKey
        ? {
            serverKey,
            ...(options.endpointUrl
              ? { endpointUrl: options.endpointUrl }
              : {}),
            ...credentials,
          }
        : {
            customUrl: customUrl ?? '',
            ...(options.displayName
              ? { displayName: options.displayName }
              : {}),
            ...(options.headers && Object.keys(options.headers).length > 0
              ? { headers: options.headers }
              : {}),
            ...credentials,
          };
      if (!flow.observing) return undefined;
      if (flow.cancelled) return await rollBack();
      const result =
        resumed?.result ??
        (await window.mcpServers.startAccountConnection(request));
      if (!flow.observing) return undefined;
      if ('error' in result)
        throw new AccountMcpConnectionError(
          result.error.code,
          result.error.header,
          {
            ...(result.error.clientSetup
              ? { clientSetup: result.error.clientSetup }
              : {}),
            ...(result.error.serverCode
              ? { serverCode: result.error.serverCode }
              : {}),
            ...(result.error.desktopSignIn !== undefined
              ? { desktopSignIn: result.error.desktopSignIn }
              : {}),
          },
        );
      let connection: AccountMcpConnectionSummary | undefined;
      if ('connection' in result) connection = result.connection;
      else if (customUrl && knownIds) {
        unbound.current.set(key, {
          customUrl,
          accountId: expectedAccountId,
          knownIds,
          result,
        });
        const created = (
          await window.mcpServers.listAccountConnections()
        ).filter(
          (candidate): boolean =>
            candidate.kind === 'CUSTOM' && !knownIds.has(candidate.id),
        );
        connection =
          created.find(
            (candidate): boolean =>
              candidate.displayName === options.displayName,
          ) ?? (created.length === 1 ? created[0] : undefined);
        unbound.current.delete(key);
      } else {
        const index = await window.mcpServers.loadIndex();
        connection = index.servers.find(
          (row): boolean =>
            row.accountConnection?.serverKey === serverKey &&
            row.accountConnection?.configId === configId,
        )?.accountConnection;
      }
      if (!flow.observing) return undefined;
      if (!connection) throw new Error('Pending connection unavailable.');
      if ('authorizationUrl' in result && !flow.cancelled)
        options.onAuthorizing?.(result.embeddedUrl);
      flow.id = connection.id;
      if (!flow.cancelled) wrote();
      const connectionKey = accountMcpConnectionKey(connection);
      if (!flows.current.has(connectionKey)) {
        flows.current.set(connectionKey, flow);
        keys.push(connectionKey);
        updatePending();
      }
      if (!flow.observing) return undefined;
      if (flow.cancelled) return await rollBack();
      try {
        await options.onStarted?.(connection);
      } catch (startedError) {
        await release(flow);
        throw startedError;
      }
      started = connection;
      if (!flow.observing) return undefined;
      if (flow.cancelled) return await rollBack();
      await refresh();
      if (!flow.observing) return undefined;
      if (flow.cancelled) return await rollBack();
      let thrown: { readonly error: unknown } | undefined;
      let covered = flow.reopens;
      const poll = async (): Promise<
        | Awaited<ReturnType<typeof window.mcpServers.awaitAccountConnection>>
        | undefined
      > => {
        thrown = undefined;
        covered = flow.reopens;
        try {
          return await window.mcpServers.awaitAccountConnection(connection.id);
        } catch (error) {
          reportClientAppError(error);
          thrown = { error };
          return undefined;
        }
      };
      let settled = connection.status === 'PENDING' ? await poll() : connection;
      while (
        flow.observing &&
        !flow.cancelled &&
        (settled === undefined ||
          'error' in settled ||
          settled.status !== 'CONNECTED')
      ) {
        await flow.reopening;
        if (flow.reopens === covered) break;
        settled = await poll();
      }
      if (settled === undefined) {
        if (!flow.observing) return undefined;
        throw thrown?.error;
      }
      if (!flow.observing) return undefined;
      if (flow.cancelled) return await rollBack();
      if ('error' in settled)
        throw new AccountMcpConnectionError(
          settled.error.code,
          settled.error.header,
          settled.error.serverCode
            ? { serverCode: settled.error.serverCode }
            : {},
        );
      if (settled.status !== 'CONNECTED') {
        if (flow.discard) await release(flow);
        setError(
          'Connection needs attention. Connect again.',
          null,
          key,
          options.errorOperation,
          accountMcpConnectionKey(connection),
        );
        report({
          kind: 'failed',
          message: 'Connection needs attention. Connect again.',
        });
        return undefined;
      }
      await options.onConnected?.(settled);
      noteAccountMcpConnectedHere(settled.id, startedAt);
      report({ kind: 'connected', connection: settled });
      return undefined;
    } catch (error) {
      if (!flow.observing) return undefined;
      if (flow.cancelled) await rollBack();
      const code =
        typeof error === 'object' && error !== null && 'code' in error
          ? error.code
          : undefined;
      const header =
        error instanceof AccountMcpConnectionError ? error.header : undefined;
      const details =
        error instanceof AccountMcpConnectionError ? error.details : {};
      const known: AccountMcpConnectionErrorCode | undefined =
        code === 'connection-timeout' ||
        code === 'account-changed' ||
        code === 'oauth-client-required' ||
        code === 'connection-limit-reached' ||
        code === 'invalid-headers' ||
        code === 'connect-refused'
          ? code
          : undefined;
      const recover = startRecovery(known, details, options);
      if (recover) {
        if (flow.cancelled) report({ kind: 'cancelled' });
        else {
          report({ kind: 'recovering' });
          recover();
        }
        return known;
      }
      const serverCode =
        known === 'oauth-client-required'
          ? ACCOUNT_MCP_CLIENT_CREDENTIALS_REQUIRED
          : details.serverCode;
      const message =
        known === 'connect-refused' &&
        serverCode === ACCOUNT_MCP_SIGN_IN_UNAVAILABLE
          ? mcpSignInUnavailableMessage(
              details.desktopSignIn === true,
              'desktop',
            )
          : known === 'connect-refused' || known === 'oauth-client-required'
            ? mcpConnectErrorMessage(serverCode)
            : known
              ? new AccountMcpConnectionError(known, header).message
              : 'Could not connect. Try again.';
      if (known) options.onFailure?.(message);
      if (flow.discard && !flow.cancelled && known !== 'account-changed')
        await release(flow);
      if (!flow.cancelled)
        setError(
          message,
          serverCode ?? null,
          key,
          options.errorOperation,
          flow.id ? accountMcpConnectionKey({ id: flow.id }) : null,
        );
      report(
        flow.cancelled ? { kind: 'cancelled' } : { kind: 'failed', message },
      );
      return known;
    } finally {
      report(
        flow.cancelled
          ? { kind: 'cancelled' }
          : { kind: 'failed', message: null },
      );
      await flow.releasePromise;
      for (const registered of keys)
        if (flows.current.get(registered) === flow)
          flows.current.delete(registered);
      if (flow.observing) updatePending();
      wrote();
      finish();
      if (flow.observing) await refresh();
    }
  };
  const cancel = async (
    targetKey: string,
    knownConnectionId?: string,
  ): Promise<boolean> => {
    const flow = flows.current.get(targetKey);
    if (!flow) return false;
    flow.cancelled = true;
    flow.cancelledConnectionId ??= knownConnectionId;
    if (!flow.id) return false;
    const reported = flow.discardReports;
    await release(flow);
    return flow.discardReports > reported;
  };
  const stopObserving = (): void => {
    observationRevision.current += 1;
    flows.current.forEach((flow): void => {
      flow.observing = false;
    });
    flows.current.clear();
    updatePending();
    setError(null);
  };
  const flowOfConnection = (
    flow: PendingConnection,
    connection: Pick<
      AccountMcpConnectionSummary,
      'id' | 'serverKey' | 'configId'
    >,
  ): boolean =>
    flow.id !== undefined
      ? flow.id === connection.id
      : flow.serverKey === connection.serverKey &&
        flow.configId === connection.configId;
  const pendingKeyForConnection: AccountMcpActions['pendingKeyForConnection'] =
    (connection) =>
      Array.from(flows.current).find(([, flow]): boolean =>
        flowOfConnection(flow, connection),
      )?.[0];
  const reopen: AccountMcpActions['reopen'] = async (connection) => {
    const flow = Array.from(flows.current.values()).find((candidate): boolean =>
      flowOfConnection(candidate, connection),
    );
    if (
      !flow?.serverKey ||
      !flow.observing ||
      flow.cancelled ||
      flow.releasePromise !== undefined
    )
      return REOPEN_ENDED;
    if (flow.id === undefined || flow.reopening) return null;
    let failure: string | null = null;
    const owned = flow;
    const request: StartAccountMcpConnectionRequest = {
      serverKey: flow.serverKey,
      configId: flow.configId,
      ...(flow.endpointUrl ? { endpointUrl: flow.endpointUrl } : {}),
      ...(flow.oauthClient ? { oauthClient: flow.oauthClient } : {}),
      ...(flow.accountId ? { expectedAccountId: flow.accountId } : {}),
    };
    const reopening = (async (): Promise<void> => {
      try {
        const result = await window.mcpServers.startAccountConnection(request);
        if ('error' in result)
          failure = new AccountMcpConnectionError(
            result.error.code,
            result.error.header,
          ).message;
        else owned.reopens += 1;
      } catch (error) {
        reportClientAppError(error);
        failure = REOPEN_FAILED;
      }
    })();
    flow.reopening = reopening;
    await reopening;
    if (flow.reopening === reopening) flow.reopening = undefined;
    return failure;
  };
  const written: AccountMcpActions['written'] = async (targetKey) => {
    await flows.current.get(targetKey)?.written;
  };
  return {
    stopObserving,
    pending,
    pendingCount: new Set(flows.current.values()).size,
    pendingKeyForConnection,
    reopen,
    written,
    isConnectingConnection: (connection): boolean =>
      pendingKeyForConnection(connection) !== undefined,
    error: failure?.message ?? null,
    errorKey: failure?.key ?? null,
    errorFor: (targetKey): string | null =>
      failure?.key === targetKey || failure?.connectionKey === targetKey
        ? failure.message
        : null,
    errorOperation: failure?.operation ?? null,
    errorCode: failure?.code ?? null,
    clearError: (): void => setError(null),
    connect,
    cancel,
    disconnect,
  };
}
