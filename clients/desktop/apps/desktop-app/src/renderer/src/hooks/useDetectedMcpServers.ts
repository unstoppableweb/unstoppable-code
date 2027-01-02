import {
  mcpAuthConnectLabel,
  mcpAuthStatusLabel,
  mcpRequirementUnknown,
} from '@canopy/ui-shared/lib';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';
import type {
  DetectedMcpServerInfo,
  ListDetectedMcpServersResponse,
  McpServerAuthStatus,
} from '@canopy/execution-engine/types/mcp-servers';
import { setMcpHttpAuthPreference } from '@canopy/execution-engine/lib/mcp-http-auth';
import { extractIpcErrorMessage } from '@/lib/errors';
import {
  isNoAuthCompletion,
  sameDetectedMcpTarget,
  targetForDetectedServer,
} from './detectedMcpServerHelpers';

const DEFAULT_LOGIN_FAILED_MESSAGE = 'OAuth login failed.';
const OAUTH_LOGIN_TIMEOUT_MESSAGE = 'OAuth login timed out before completion.';
const TARGET_UNAVAILABLE_MESSAGE = 'This MCP server is no longer available';
const DEFAULT_PROXY_TOGGLE_FAILED_MESSAGE =
  'Could not update MCP proxy setting.';
const OAUTH_POLL_INTERVAL_MS = 1_500;
const OAUTH_POLL_TIMEOUT_MS = 120_000;
const OAUTH_POLL_PENDING_STATUSES: readonly McpServerAuthStatus[] = [
  'not_connected',
  'expired',
];

export interface UseDetectedMcpServersOptions {
  onSelectionsChange?: (
    next: ChatTabPluginSelections,
  ) => void | boolean | Promise<void | boolean>;
  ownerKey?: string;
  isCurrent?: () => Promise<boolean>;
  cancelOnDispose?: boolean;
  scope?: number;
  revisions?: ReadonlySet<string>;
  revisionOf?: (server: DetectedMcpServerInfo) => string | null;
}

export interface SignInFailure {
  readonly seq: number;
  readonly message: string;
  readonly scope: number;
  readonly revision: string | null;
}

export interface UseDetectedMcpServersResult {
  initializing: boolean;
  servers: DetectedMcpServerInfo[];
  warnings: string[];
  loading: boolean;
  error: string | null;
  appliedScope: number | null;
  appliedRevisions: ReadonlySet<string> | null;
  inventoryError: string | null;
  signInFailure: SignInFailure | null;
  connectingKey: string | null;
  proxyUpdatingKey: string | null;
  refresh(this: void): Promise<void>;
  connect(
    server: DetectedMcpServerInfo,
    options?: { readonly signInRequired: boolean },
  ): Promise<boolean>;
  connectOnDevice(
    key: string,
    accepted: ChatTabPluginSelections,
    stillCurrent?: () => boolean,
  ): Promise<void>;
  cancelConnect(): void;
  signInUrl: string | undefined;
  awaitingAuthorization: boolean;
  setCanopyProxyEnabled(
    server: DetectedMcpServerInfo,
    enabled: boolean,
  ): Promise<void>;
}

interface InternalState {
  ownerKey: string | null;
  selectionKey: string | null;
  initialized: boolean;
  servers: DetectedMcpServerInfo[];
  warnings: string[];
  loading: boolean;
  error: string | null;
  appliedScope: number | null;
  appliedRevisions: ReadonlySet<string> | null;
  inventoryError: string | null;
}

const NO_REVISIONS: ReadonlySet<string> = new Set();

const EMPTY_STATE: InternalState = {
  ownerKey: null,
  selectionKey: null,
  initialized: false,
  servers: [],
  warnings: [],
  loading: false,
  error: null,
  appliedScope: null,
  appliedRevisions: null,
  inventoryError: null,
};

function findMatchingServer(
  response: ListDetectedMcpServersResponse,
  server: DetectedMcpServerInfo,
): DetectedMcpServerInfo | undefined {
  return response.servers.find((entry) => sameDetectedMcpTarget(server, entry));
}

function isOAuthStillPending(
  server: DetectedMcpServerInfo | undefined,
  initialErrorRevision?: string,
  startedUnknown = false,
): boolean {
  if (startedUnknown && server && mcpRequirementUnknown(server)) return true;
  if (
    server?.authStatus === 'error' &&
    initialErrorRevision !== undefined &&
    server.authErrorRevision === initialErrorRevision
  ) {
    return true;
  }
  return server
    ? OAUTH_POLL_PENDING_STATUSES.includes(server.authStatus)
    : false;
}

export function getOAuthFailureMessage(
  server: DetectedMcpServerInfo | undefined,
  initialErrorRevision?: string,
): string | null {
  if (server?.authStatus !== 'error') {
    return null;
  }
  if (
    initialErrorRevision !== undefined &&
    server.authErrorRevision === initialErrorRevision
  ) {
    return null;
  }
  return server.lastError ?? DEFAULT_LOGIN_FAILED_MESSAGE;
}

interface LocalAttempt {
  readonly key: string;
  readonly owner: string;
  readonly selectionKey: string | null;
  readonly scope: number;
  readonly revision: string | null;
  cancelled: boolean;
  cancelFlow: boolean;
  flowId?: string;
  wake?: () => void;
}

export function useDetectedMcpServers(
  selections: ChatTabPluginSelections | null,
  options: UseDetectedMcpServersOptions = {},
): UseDetectedMcpServersResult {
  const [state, setState] = useState<InternalState>(EMPTY_STATE);
  const [connectingKey, setConnectingKey] = useState<string | null>(null);
  const [signInFailure, setSignInFailure] = useState<SignInFailure | null>(
    null,
  );
  const signInFailureSeq = useRef(0);
  const failSignIn = useCallback(
    (message: string, attempt: LocalAttempt): void => {
      signInFailureSeq.current += 1;
      setSignInFailure({
        seq: signInFailureSeq.current,
        message,
        scope: attempt.scope,
        revision: attempt.revision,
      });
    },
    [],
  );
  const [signInUrl, setSignInUrl] = useState<string | undefined>();
  const [awaitingAuthorization, setAwaitingAuthorization] = useState(false);
  const localAttempt = useRef<LocalAttempt | null>(null);
  const ownerRef = useRef(options.ownerKey ?? 'default');
  ownerRef.current = options.ownerKey ?? 'default';
  const scopeRef = useRef(options.scope ?? 0);
  scopeRef.current = options.scope ?? 0;
  const revisionsRef = useRef(options.revisions ?? NO_REVISIONS);
  revisionsRef.current = options.revisions ?? NO_REVISIONS;
  const revisionOfRef = useRef(options.revisionOf);
  revisionOfRef.current = options.revisionOf;
  const isCurrentRef = useRef(options.isCurrent);
  isCurrentRef.current = options.isCurrent;
  const cancelOnDisposeRef = useRef(options.cancelOnDispose === true);
  cancelOnDisposeRef.current = options.cancelOnDispose === true;
  const mounted = useRef(true);
  const validAttempt = useCallback(
    (attempt: LocalAttempt): boolean =>
      mounted.current &&
      !attempt.cancelled &&
      localAttempt.current === attempt &&
      ownerRef.current === attempt.owner &&
      (selectionsRef.current ? JSON.stringify(selectionsRef.current) : null) ===
        attempt.selectionKey,
    [],
  );
  const stopAttempt = useCallback((cancelFlow: boolean): void => {
    const attempt = localAttempt.current;
    if (!attempt) return;
    attempt.cancelled = true;
    attempt.cancelFlow = cancelFlow;
    attempt.wake?.();
    if (cancelFlow && attempt.flowId)
      void window.mcpServers
        .cancelOAuthLogin(attempt.flowId)
        .catch(() => undefined);
    localAttempt.current = null;
    if (mounted.current) {
      setConnectingKey(null);
      setSignInUrl(undefined);
      setAwaitingAuthorization(false);
    }
  }, []);
  const cancelConnect = useCallback(
    (): void => stopAttempt(true),
    [stopAttempt],
  );
  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
      stopAttempt(cancelOnDisposeRef.current);
      requestSeqRef.current += 1;
    };
  }, [stopAttempt]);
  useEffect(() => {
    stopAttempt(cancelOnDisposeRef.current);
    requestSeqRef.current += 1;
    setState((previous) =>
      previous === EMPTY_STATE ? previous : { ...EMPTY_STATE },
    );
    setSignInFailure(null);
  }, [options.ownerKey, stopAttempt]);
  const [proxyUpdatingKey, setProxyUpdatingKey] = useState<string | null>(null);

  const requestSeqRef = useRef<number>(0);
  const inventoryFailure = useRef<string | null>(null);
  const selectionsRef = useRef<ChatTabPluginSelections | null>(selections);
  selectionsRef.current = selections;

  const onSelectionsChangeRef = useRef<
    UseDetectedMcpServersOptions['onSelectionsChange']
  >(options.onSelectionsChange);
  onSelectionsChangeRef.current = options.onSelectionsChange;

  const fetchInventory =
    useCallback(async (): Promise<ListDetectedMcpServersResponse | null> => {
      const current = selectionsRef.current;
      if (current === null) {
        requestSeqRef.current += 1;
        setState({ ...EMPTY_STATE });
        return null;
      }
      const owner = ownerRef.current;
      const scope = scopeRef.current;
      const revisions = revisionsRef.current;
      const seq = requestSeqRef.current + 1;
      requestSeqRef.current = seq;
      inventoryFailure.current = null;
      setState((prev) => ({
        initialized: prev.initialized,
        ownerKey: prev.ownerKey,
        selectionKey: prev.selectionKey,
        servers: prev.servers,
        warnings: prev.warnings,
        loading: true,
        error: null,
        appliedScope: prev.appliedScope,
        appliedRevisions: prev.appliedRevisions,
        inventoryError: prev.inventoryError,
      }));
      try {
        const response: ListDetectedMcpServersResponse =
          await window.mcpServers.listDetected({ selections: current });
        if (
          !mounted.current ||
          ownerRef.current !== owner ||
          seq !== requestSeqRef.current
        )
          return null;
        setState({
          ownerKey: owner,
          selectionKey: JSON.stringify(current),
          initialized: true,
          servers: response.servers,
          warnings: response.warnings,
          loading: false,
          error: null,
          appliedScope: scope,
          appliedRevisions: revisions,
          inventoryError: null,
        });
        return response;
      } catch (err: unknown) {
        if (
          !mounted.current ||
          ownerRef.current !== owner ||
          seq !== requestSeqRef.current
        )
          return null;
        const message =
          err instanceof Error && err.message.length > 0
            ? err.message
            : 'Could not load MCP servers.';
        inventoryFailure.current = message;
        setState({
          ownerKey: owner,
          selectionKey: JSON.stringify(current),
          initialized: true,
          servers: [],
          warnings: [],
          loading: false,
          error: message,
          appliedScope: null,
          appliedRevisions: null,
          inventoryError: message,
        });
        return null;
      }
    }, []);

  const pollUntilOAuthCompletes = useCallback(
    async (
      server: DetectedMcpServerInfo,
      attempt: LocalAttempt,
      finishedWithoutFlow: boolean,
      signInRequired = false,
    ): Promise<boolean> => {
      const startedAt = Date.now();
      const initialErrorRevision =
        server.authStatus === 'error' ? server.authErrorRevision : undefined;
      const startedUnknown = mcpRequirementUnknown(server);
      while (
        validAttempt(attempt) &&
        Date.now() - startedAt < OAUTH_POLL_TIMEOUT_MS
      ) {
        await new Promise<void>((resolve) => {
          const timer = window.setTimeout(resolve, OAUTH_POLL_INTERVAL_MS);
          attempt.wake = (): void => {
            window.clearTimeout(timer);
            resolve();
          };
        });
        if (!validAttempt(attempt)) return false;
        if (isCurrentRef.current && !(await isCurrentRef.current()))
          return false;
        if (!validAttempt(attempt)) return false;
        const response = await fetchInventory();
        if (!validAttempt(attempt)) return false;
        if (!response) {
          if (inventoryFailure.current !== null)
            throw new Error('Couldn’t refresh sign-in status. Try again.');
          continue;
        }
        const matchingServer = findMatchingServer(response, server);
        if (!matchingServer) throw new Error(TARGET_UNAVAILABLE_MESSAGE);
        const failureMessage = getOAuthFailureMessage(
          matchingServer,
          initialErrorRevision,
        );
        if (failureMessage) throw new Error(failureMessage);
        if (matchingServer.authStatus === 'connected') return true;
        if (finishedWithoutFlow && isNoAuthCompletion(server, matchingServer))
          return true;
        if (
          !isOAuthStillPending(
            matchingServer,
            initialErrorRevision,
            startedUnknown,
          ) &&
          !(signInRequired && matchingServer.authStatus === 'not_configured')
        )
          throw new Error(
            'Couldn’t confirm this MCP server’s sign-in. Try again.',
          );
      }
      if (validAttempt(attempt)) throw new Error(OAUTH_LOGIN_TIMEOUT_MESSAGE);
      return false;
    },
    [fetchInventory, validAttempt],
  );

  const selectionsKey = selections ? JSON.stringify(selections) : null;
  const revisionsKey = [...(options.revisions ?? NO_REVISIONS)]
    .sort()
    .join('|');
  useEffect((): void => {
    void fetchInventory();
  }, [fetchInventory, selectionsKey, revisionsKey, options.ownerKey]);

  useEffect(
    () =>
      window.mcpServers.onAuthChanged?.(() => {
        void fetchInventory();
      }),
    [fetchInventory],
  );

  useEffect(() => {
    const expirations = state.servers.flatMap((server) =>
      server.authStatus === 'connected' &&
      server.expiresAt &&
      Number.isFinite(Date.parse(server.expiresAt))
        ? [Date.parse(server.expiresAt)]
        : [],
    );
    if (expirations.length === 0) return;
    const timer = window.setTimeout(
      () => {
        setState((previous) => ({
          ...previous,
          servers: previous.servers.map((server): DetectedMcpServerInfo => {
            if (
              server.authStatus !== 'connected' ||
              !server.expiresAt ||
              Date.parse(server.expiresAt) > Date.now()
            )
              return server;
            return {
              ...server,
              authStatus: 'expired',
              authStatusLabel: mcpAuthStatusLabel('expired', server.canRefresh),
              canConnect:
                mcpAuthConnectLabel('expired', server.canRefresh) !== undefined,
              connectLabel: mcpAuthConnectLabel('expired', server.canRefresh),
            };
          }),
        }));
      },
      Math.min(
        2_147_483_647,
        Math.max(0, Math.min(...expirations) - Date.now()),
      ),
    );
    return (): void => window.clearTimeout(timer);
  }, [state.servers]);

  useEffect(() => {
    const attempt = localAttempt.current;
    if (
      attempt &&
      state.initialized &&
      !state.loading &&
      state.error === null &&
      !state.servers.some((server) => server.key === attempt.key)
    ) {
      stopAttempt(false);
      if (state.selectionKey === attempt.selectionKey) {
        setState((previous) => ({
          ...previous,
          error: TARGET_UNAVAILABLE_MESSAGE,
        }));
        failSignIn(TARGET_UNAVAILABLE_MESSAGE, attempt);
      }
    }
  }, [state, stopAttempt, failSignIn]);

  useEffect(() => {
    if (selectionsKey === null) stopAttempt(false);
  }, [selectionsKey, stopAttempt]);

  useEffect(() => {
    setSignInFailure(null);
  }, [selectionsKey]);

  const refresh = useCallback(async (): Promise<void> => {
    await fetchInventory();
  }, [fetchInventory]);

  const connect = useCallback(
    async (
      server: DetectedMcpServerInfo,
      options?: { readonly signInRequired: boolean },
    ): Promise<boolean> => {
      const signInRequired =
        options?.signInRequired === true &&
        server.enabled &&
        server.type === 'http' &&
        server.httpAuthHandler === 'canopy' &&
        server.serverId !== undefined &&
        server.configId !== undefined;
      if (
        !server.enabled ||
        (!server.canConnect && !signInRequired) ||
        localAttempt.current !== null
      ) {
        return false;
      }
      const standaloneRequest =
        server.serverId && server.configId
          ? {
              serverId: server.serverId,
              configId: server.configId,
            }
          : null;
      const pluginRequest =
        server.marketplaceId && server.pluginName && server.pluginServerName
          ? {
              plugin: {
                marketplaceId: server.marketplaceId,
                pluginName: server.pluginName,
                serverName: server.pluginServerName,
                ...(server.pluginProvider
                  ? { provider: server.pluginProvider }
                  : {}),
              },
            }
          : null;
      const request = standaloneRequest ?? pluginRequest;
      if (!request) {
        return false;
      }

      const attempt: LocalAttempt = {
        key: server.key,
        owner: ownerRef.current,
        selectionKey: selectionsRef.current
          ? JSON.stringify(selectionsRef.current)
          : null,
        scope: scopeRef.current,
        revision: revisionOfRef.current?.(server) ?? null,
        cancelled: false,
        cancelFlow: false,
      };
      localAttempt.current = attempt;
      setConnectingKey(server.key);
      setState((prev) => ({ ...prev, error: null }));
      setSignInFailure(null);
      try {
        if (isCurrentRef.current && !(await isCurrentRef.current()))
          return false;
        if (!validAttempt(attempt)) return false;
        const response = await window.mcpServers.startOAuthLogin({
          ...request,
          force: signInRequired,
        });
        attempt.flowId = response.flowId;
        if (!validAttempt(attempt)) {
          if (attempt.cancelFlow && response.flowId)
            await window.mcpServers.cancelOAuthLogin(response.flowId);
          return false;
        }
        setSignInUrl(response.authorizationUrl);
        setAwaitingAuthorization(response.status === 'started');
        const finishedWithoutFlow =
          response.status === 'completed' && response.flowId === undefined;
        if (response.status === 'completed') {
          const inventory = await fetchInventory();
          if (!validAttempt(attempt)) return false;
          if (!inventory && inventoryFailure.current !== null)
            throw new Error('Couldn’t refresh sign-in status. Try again.');
          if (inventory) {
            const current = findMatchingServer(inventory, server);
            if (!current) throw new Error(TARGET_UNAVAILABLE_MESSAGE);
            if (
              current.authStatus === 'connected' ||
              (finishedWithoutFlow && isNoAuthCompletion(server, current))
            )
              return true;
          }
        }
        return await pollUntilOAuthCompletes(
          server,
          attempt,
          finishedWithoutFlow,
          signInRequired && response.status === 'started',
        );
      } catch (err: unknown) {
        if (attempt.flowId)
          void window.mcpServers
            .cancelOAuthLogin(attempt.flowId)
            .catch(() => undefined);
        const message =
          err instanceof Error && err.message.length > 0
            ? extractIpcErrorMessage(err)
            : DEFAULT_LOGIN_FAILED_MESSAGE;
        if (validAttempt(attempt)) {
          setState((prev) => ({ ...prev, error: message }));
          failSignIn(message, attempt);
        }
        return false;
      } finally {
        if (localAttempt.current === attempt) {
          localAttempt.current = null;
          if (mounted.current) {
            setConnectingKey(null);
            setSignInUrl(undefined);
            setAwaitingAuthorization(false);
          }
        }
      }
    },
    [fetchInventory, pollUntilOAuthCompletes, validAttempt, failSignIn],
  );

  const connectOnDevice = useCallback(
    async (
      key: string,
      accepted: ChatTabPluginSelections,
      stillCurrent?: () => boolean,
    ): Promise<void> => {
      const owner = ownerRef.current;
      const scope = scopeRef.current;
      const revisions = revisionsRef.current;
      const response = await window.mcpServers.listDetected({
        selections: accepted,
      });
      if (
        !mounted.current ||
        ownerRef.current !== owner ||
        stillCurrent?.() === false
      )
        return;
      const server = response.servers.find((entry) => entry.key === key);
      if (
        !server ||
        server.httpAuthHandler !== 'canopy' ||
        (!server.canConnect && server.authStatus !== 'connected')
      )
        throw new Error('This MCP server cannot sign in on this desktop.');
      selectionsRef.current = accepted;
      setState({
        ownerKey: owner,
        selectionKey: JSON.stringify(accepted),
        initialized: true,
        servers: response.servers,
        warnings: response.warnings,
        loading: false,
        error: null,
        appliedScope: scope,
        appliedRevisions: revisions,
        inventoryError: null,
      });
      setSignInFailure(null);
      if (server.authStatus !== 'connected') await connect(server);
    },
    [connect],
  );

  const setCanopyProxyEnabled = useCallback(
    async (server: DetectedMcpServerInfo, enabled: boolean): Promise<void> => {
      if (!server.canToggleCanopyProxy) {
        return;
      }
      const target = targetForDetectedServer(server);
      if (target === null) {
        return;
      }

      const currentSelections =
        selectionsRef.current ??
        ({
          collectionIds: [],
          skillRefs: [],
          pluginRefs: [],
        } satisfies ChatTabPluginSelections);

      const owner = ownerRef.current;
      setProxyUpdatingKey(server.key);
      setState((prev) => ({ ...prev, error: null }));
      try {
        const next = setMcpHttpAuthPreference(
          currentSelections,
          target,
          enabled ? 'canopy' : 'provider',
        );
        const callback = onSelectionsChangeRef.current;
        if (callback) {
          if ((await callback(next)) === false)
            throw new Error(DEFAULT_PROXY_TOGGLE_FAILED_MESSAGE);
          if (!mounted.current || ownerRef.current !== owner) return;
          selectionsRef.current = next;
        }
        await fetchInventory();
      } catch {
        setState((prev) => ({
          ...prev,
          error: DEFAULT_PROXY_TOGGLE_FAILED_MESSAGE,
        }));
      } finally {
        setProxyUpdatingKey((current) =>
          current === server.key ? null : current,
        );
      }
    },
    [fetchInventory],
  );

  const hasSelections = selections !== null;
  const initializing =
    hasSelections &&
    (!state.initialized ||
      state.selectionKey !== selectionsKey ||
      state.ownerKey !== (options.ownerKey ?? 'default'));
  return useMemo(
    (): UseDetectedMcpServersResult => ({
      servers: !hasSelections || initializing ? [] : state.servers,
      warnings: !hasSelections || initializing ? [] : state.warnings,
      loading: hasSelections && (state.loading || initializing),
      initializing,
      error: !hasSelections || initializing ? null : state.error,
      appliedScope: !hasSelections || initializing ? null : state.appliedScope,
      appliedRevisions:
        !hasSelections || initializing ? null : state.appliedRevisions,
      inventoryError:
        !hasSelections || initializing ? null : state.inventoryError,
      signInFailure: !hasSelections || initializing ? null : signInFailure,
      connectingKey,
      proxyUpdatingKey,
      refresh,
      connect,
      connectOnDevice,
      cancelConnect,
      signInUrl,
      awaitingAuthorization,
      setCanopyProxyEnabled,
    }),
    [
      hasSelections,
      state.servers,
      state.warnings,
      state.loading,
      initializing,
      state.error,
      state.appliedScope,
      state.appliedRevisions,
      state.inventoryError,
      signInFailure,
      connectingKey,
      proxyUpdatingKey,
      refresh,
      connect,
      connectOnDevice,
      cancelConnect,
      signInUrl,
      awaitingAuthorization,
      setCanopyProxyEnabled,
    ],
  );
}
