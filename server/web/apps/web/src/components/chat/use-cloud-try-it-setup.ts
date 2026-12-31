'use client';

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  CURATED_MCP_TRY_IT_SOURCE_ID,
  ACCOUNT_MCP_TRY_IT_SOURCE_ID,
  type TryItCapability,
} from '@canopy/protocol/try-it';
import type { AccountMcpConnection } from '@canopy/protocol/mcp-servers';
import { CUSTOMIZE_LABEL } from '@canopy/protocol/ui-labels';
import type { RemoteControlPluginCatalogMcpServer } from '@canopy/protocol/remote-control/shell';
import type { TryItSetupAction } from '@canopy/ui-shared/components';
import {
  accountMcpConnectionRequiresAuth,
  dismissMcpCallbackFailure,
  mcpConnectFailure,
  useAccountMcpConnectionStart,
  useMcpCatalogRefresh,
  type AccountMcpBlockedPopupPlan,
  type AccountMcpConnectionTarget,
  type McpCallbackFailure,
} from '@/components/remote-control/chat/AccountMcpConnection';
import { accountMcpEndpointTarget } from '@/components/remote-control/chat/account-mcp-endpoints';
import { CHAT_PAGE } from '@/lib/account-api-contracts';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import { fetchCloudCapabilityCatalog } from '@/lib/cloud-client/cloud-capability-catalog';
import { accountMcpConnectionsOf } from '@/lib/remote-control/cloud-mcp-service';
import type {
  CloudTryItSetupPhase,
  CloudTryItSetupState,
} from './use-try-it-sign-in-continuation';

export interface CloudTryItSetupPort {
  setPhase: (phase: CloudTryItSetupPhase) => void;
  resume: () => boolean;
}

export interface CloudTryItSetup {
  setup?: TryItSetupAction;
  loading: boolean;
  errorMessage?: string;
}

type ResolvedTarget =
  | {
      kind: 'ready';
      target: AccountMcpConnectionTarget;
      requiresSignIn: boolean;
      connected: boolean;
    }
  | { kind: 'unavailable'; message: string };

interface Loaded {
  readonly key: string;
  readonly connections: readonly AccountMcpConnection[] | null;
  readonly servers: readonly RemoteControlPluginCatalogMcpServer[] | null;
}

function connectionStateOf(
  connection: AccountMcpConnection,
): AccountMcpConnectionTarget['connectionState'] {
  return connection.status === 'CONNECTED'
    ? 'connected'
    : connection.status === 'REAUTH_REQUIRED'
      ? 'reauth_required'
      : 'not_connected';
}

export function resolveCloudTryItSetupTarget(
  capability: TryItCapability,
  connections: readonly AccountMcpConnection[],
  servers: readonly RemoteControlPluginCatalogMcpServer[],
): ResolvedTarget {
  if (
    capability.kind !== 'mcp' ||
    (capability.sourceId !== CURATED_MCP_TRY_IT_SOURCE_ID &&
      capability.sourceId !== ACCOUNT_MCP_TRY_IT_SOURCE_ID)
  )
    return {
      kind: 'unavailable',
      message: `${capability.name} needs setup from its details page.`,
    };
  const curated = capability.sourceId === CURATED_MCP_TRY_IT_SOURCE_ID;
  const matching = connections.filter(
    (connection) =>
      connection.kind === (curated ? 'CURATED' : 'CUSTOM') &&
      connection.serverKey === capability.catalogId,
  );
  if (matching.length > 1)
    return {
      kind: 'unavailable',
      message: `${capability.name} has more than one connection. Remove the extra one, then retry.`,
    };
  const connection = matching[0];
  if (!connection && !curated)
    return {
      kind: 'unavailable',
      message: `${capability.name} isn't connected to your account. Add it again, then retry.`,
    };
  const configs = servers.filter(
    (server) =>
      server.serverId === capability.catalogId &&
      (curated || server.connectionId === connection?.id),
  );
  const configId =
    connection?.configId ??
    (configs.length === 1
      ? configs[0]?.configId
      : configs.find((server) => server.configId === 'default')?.configId);
  if (configId === undefined)
    return {
      kind: 'unavailable',
      message: `${capability.name} isn't available to connect here.`,
    };
  const server = configs.find((entry) => entry.configId === configId);
  if (server?.connectionState === 'desktop_only')
    return {
      kind: 'unavailable',
      message: `${capability.name} connects from the desktop app.`,
    };
  if (
    connection?.enabled === false ||
    (connection?.status === 'CONNECTED' && server?.connectionEnabled === false)
  )
    return {
      kind: 'unavailable',
      message: `${capability.name} is turned off. Turn it on, then retry.`,
    };
  const connectionState =
    server?.connectionState ??
    (connection ? connectionStateOf(connection) : 'not_connected');
  const requiresAuth =
    connection?.authMode !== undefined
      ? connection.authMode !== 'NONE'
      : server
        ? accountMcpConnectionRequiresAuth(server)
        : undefined;
  const target: AccountMcpConnectionTarget = {
    key: `try-it:${capability.sourceId}:${capability.catalogId}/${configId}`,
    serverKey: capability.catalogId,
    configId,
    connectionState,
    ...(requiresAuth === undefined
      ? {}
      : { connectionRequiresAuth: requiresAuth }),
    ...(server?.authMode === undefined ? {} : { authMode: server.authMode }),
    ...accountMcpEndpointTarget(
      server?.urlOptions,
      server?.connectionId === undefined ? null : server,
    ),
  };
  return {
    kind: 'ready',
    target,
    requiresSignIn: requiresAuth !== false,
    connected:
      connection?.status === 'CONNECTED' && connectionState === 'connected',
  };
}

async function loadSetupFacts(
  accountKey: string,
): Promise<Omit<Loaded, 'key'>> {
  const [connections, catalog] = await Promise.all([
    fetchBackendUrl('/cloud/mcp-connections', { cache: 'no-store' })
      .then(async (response) =>
        accountMcpConnectionsOf(
          response.status,
          response.ok ? await response.json() : null,
        ),
      )
      .catch(() => null),
    fetchCloudCapabilityCatalog({ scope: accountKey, forceRefresh: true }),
  ]);
  return { connections, servers: catalog?.mcpServers ?? null };
}

export function useCloudTryItSetup(input: {
  chatExternalId: string;
  capability: TryItCapability;
  state: CloudTryItSetupState;
  port: CloudTryItSetupPort;
}): CloudTryItSetup {
  const { chatExternalId, capability, state, port } = input;
  const { requestId, accountKey, phase } = state;
  const identity = `${accountKey}\u0000${chatExternalId}\u0000${requestId}\u0000${capability.sourceId}\u0000${capability.catalogId}`;
  const portRef = useRef(port);
  useLayoutEffect(() => {
    portRef.current = port;
  });

  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const read = useRef(0);
  const refresh = useCallback(async (): Promise<void> => {
    const current = ++read.current;
    const facts = await loadSetupFacts(accountKey);
    if (current === read.current) setLoaded({ key: identity, ...facts });
  }, [accountKey, identity]);
  useEffect(() => {
    void refresh();
    return () => {
      read.current += 1;
    };
  }, [refresh]);

  const current = loaded?.key === identity ? loaded : null;
  const resolved = useMemo((): ResolvedTarget | null => {
    if (!current?.connections || !current.servers) return null;
    return resolveCloudTryItSetupTarget(
      capability,
      current.connections,
      current.servers,
    );
  }, [capability, current]);
  const loadFailed =
    current !== null &&
    (current.connections === null || current.servers === null);
  const targets = useMemo(
    () => (resolved?.kind === 'ready' ? [resolved.target] : []),
    [resolved],
  );

  const returnTo = useRef<string | null>(null);
  const blockedPopupReturn = useCallback(
    (): AccountMcpBlockedPopupPlan | null =>
      returnTo.current === null
        ? null
        : { returnTo: returnTo.current, discard: () => undefined },
    [],
  );
  const [message, setMessage] = useState<string | undefined>(undefined);
  const attemptRef = useRef<{ id?: string; cancel: () => void } | null>(null);
  const suppressed = useRef(false);
  const [ended, setEnded] = useState<object | null>(null);
  const fail = useCallback((attempt: object | null, text?: string): void => {
    if (attempt !== null && attemptRef.current !== attempt) return;
    const owned = attemptRef.current;
    attemptRef.current = null;
    suppressed.current = true;
    owned?.cancel();
    setMessage(text);
    portRef.current.setPhase('failed');
  }, []);
  const connection = useAccountMcpConnectionStart(targets, refresh, {
    blockedPopupReturn,
    watchAuthorization: true,
    onAttemptStarted: (_key, id): void => {
      if (attemptRef.current && id) attemptRef.current.id = id;
    },
    onAuthorizationEnded: (_key, id): void => {
      const attempt = attemptRef.current;
      if (attempt && attempt.id === id) {
        void refresh().then(() => {
          if (attemptRef.current === attempt) setEnded(attempt);
        });
      }
    },
  });
  const failure = useMcpCatalogRefresh(true, refresh);

  useLayoutEffect(() => {
    suppressed.current = false;
    return () => {
      const attempt = attemptRef.current;
      attemptRef.current = null;
      suppressed.current = true;
      attempt?.cancel();
    };
  }, [identity]);

  const handled = useRef<McpCallbackFailure | null>(null);
  const target = resolved?.kind === 'ready' ? resolved.target : null;
  useEffect(() => {
    if (failure === null || handled.current === failure || target === null)
      return;
    const mine =
      failure.attemptId !== undefined
        ? failure.attemptId === attemptRef.current?.id
        : failure.serverKey === target.serverKey;
    if (!mine || suppressed.current || phase === 'cancelled') return;
    handled.current = failure;
    connection.cancelAuthorization(target.key);
    fail(attemptRef.current, mcpConnectFailure(failure.code).message);
  }, [failure, target, phase, connection, fail]);

  const resumed = useRef<string | null>(null);
  const connected = resolved?.kind === 'ready' && resolved.connected;
  useEffect(() => {
    if (
      !connected ||
      suppressed.current ||
      phase === 'cancelled' ||
      resumed.current === identity
    )
      return;
    resumed.current = identity;
    const attempt = attemptRef.current;
    attemptRef.current = null;
    attempt?.cancel();
    setMessage(undefined);
    portRef.current.setPhase('idle');
    portRef.current.resume();
  }, [connected, phase, identity]);

  useEffect(() => {
    if (ended && ended === attemptRef.current && !connected) fail(ended);
  }, [ended, connected, fail]);

  const activate = useCallback((): void => {
    if (attemptRef.current || target === null) return;
    const attempt = {
      cancel: (): void => connection.cancelAuthorization(target.key),
    };
    attemptRef.current = attempt;
    suppressed.current = false;
    returnTo.current = `${CHAT_PAGE}/${encodeURIComponent(chatExternalId)}`;
    setMessage(undefined);
    if (failure !== null) dismissMcpCallbackFailure(failure);
    portRef.current.setPhase('active');
    void connection
      .start(target)
      .then((outcome) => {
        if (attemptRef.current !== attempt) return;
        if (outcome.kind === 'authorizing' || outcome.kind === 'connected')
          return;
        if (
          outcome.kind === 'token_required' ||
          outcome.kind === 'client_required'
        ) {
          fail(
            attempt,
            `${capability.name} needs credentials to connect. Connect it from ${CUSTOMIZE_LABEL}, then retry.`,
          );
          return;
        }
        if (outcome.code === 'endpoint_required') {
          fail(
            attempt,
            `Choose an endpoint for ${capability.name} in ${CUSTOMIZE_LABEL}, then retry.`,
          );
          return;
        }
        fail(attempt, mcpConnectFailure(outcome.code).message);
      })
      .catch(() => fail(attempt));
  }, [target, chatExternalId, failure, connection, capability.name, fail]);

  const cancel = useCallback((): void => {
    const attempt = attemptRef.current;
    attemptRef.current = null;
    suppressed.current = true;
    attempt?.cancel();
    setMessage(undefined);
    portRef.current.setPhase('cancelled');
    if (!attempt && target !== null) connection.cancelAuthorization(target.key);
  }, [target, connection]);

  const retryLoad = useCallback((): void => {
    suppressed.current = false;
    setMessage(undefined);
    setLoaded(null);
    portRef.current.setPhase('idle');
    void refresh();
  }, [refresh]);

  const unavailable = loadFailed
    ? `Couldn't load ${capability.name} setup. Try again.`
    : resolved?.kind === 'unavailable'
      ? resolved.message
      : undefined;
  useEffect(() => {
    if (unavailable !== undefined && (phase === 'idle' || phase === 'active'))
      fail(attemptRef.current, unavailable);
  }, [unavailable, phase, fail]);

  if (unavailable !== undefined)
    return {
      setup: {
        requiresSignIn: true,
        route: 'external',
        onActivate: retryLoad,
        onCancel: cancel,
      },
      loading: false,
      errorMessage: unavailable,
    };
  return {
    setup: {
      requiresSignIn:
        resolved?.kind === 'ready' ? resolved.requiresSignIn : true,
      route: 'external',
      onActivate: activate,
      onCancel: cancel,
    },
    loading: target === null,
    ...(message === undefined ? {} : { errorMessage: message }),
  };
}
