'use client';

import { ACCOUNT_MCP_CONNECTIONS_CHANGED_EVENT } from '@/lib/remote-control/cloud-mcp-service';
import { isDesktopCatalogEntryId } from '@/lib/mcp-connections/desktop-server-key';
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type JSX,
  type ReactNode,
} from 'react';
import {
  ACCOUNT_MCP_CLIENT_CREDENTIALS_REQUIRED,
  ACCOUNT_MCP_ENDPOINT_REQUIRED,
  ACCOUNT_MCP_SIGN_IN_UNAVAILABLE,
  parseAccountMcpClientSetup,
  type AccountMcpClientSetup,
} from '@canopy/protocol/mcp-servers';
import type { CuratedMcpUrlOption } from '@canopy/protocol/mcp-catalog';
import type {
  RemoteControlMcpConnectionMetadata,
  RemoteControlPluginCatalogUnifiedEntry,
} from '@canopy/protocol/remote-control/shell';
import type { AccountMcpSeam } from '@canopy/ui-app';
import {
  McpConnectActionButton,
  McpToolSelection,
} from '@canopy/ui-app/capability';
import {
  type ButtonSize,
  ChoiceField,
  FormField,
  McpClientSetupDetails,
  McpSignInPendingActions,
  MCP_SIGN_IN_WAITING_LABEL,
  StatusLabel,
  TextInput,
} from '@canopy/ui-shared/components';
import {
  mcpClientSetupCollectsClient,
  mcpConnectErrorCodeTitle,
  mcpConnectErrorMessage,
  mcpSignInUnavailableMessage,
} from '@canopy/ui-shared/lib';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import {
  MCP_OAUTH_FLOW_TTL_MS,
  type McpConnectionCompletion,
} from '@/lib/mcp-connections/completion-message';
import {
  SafeFetchTimeoutError,
  withDeadline,
} from '@/lib/remote-control/safe-fetch';
import {
  accountMcpStartRequestKey,
  createMcpSignInRowStore,
  holdMcpSignInWaits,
  ignoreMcpSignInFailure,
  isOwnMcpSignInCompletion,
  noteOwnMcpConnected,
  startMcpSignInAttempt,
  subscribeMcpConnectionCompletions,
  type AccountMcpStartRequests,
} from '@/lib/remote-control/mcp-sign-in-page-state';
import {
  acknowledgeAccountMcpStart,
  fetchAccountMcpUpstreamTools,
  type AccountMcpStartData,
  saveAccountMcpEnabledTools,
} from '@/lib/remote-control/cloud-mcp-service';
import { webMcpSignInPlacements } from '@/lib/remote-control/mcp-sign-in-placement';

export interface McpCallbackFailure {
  readonly code: string;
  readonly serverKey: string | null;
  readonly attemptId?: string;
}

interface McpCallbackParams {
  readonly connected: boolean;
  readonly failure: McpCallbackFailure | null;
}

const CALLBACK_PARAMS = ['mcp_connected', 'mcp_error', 'mcp_error_server'];
const NO_CALLBACK: McpCallbackParams = { connected: false, failure: null };

export function mcpErrorCode(value: unknown): string | null {
  return typeof value === 'string' && /^[a-z0-9_-]{1,64}$/i.test(value)
    ? value
    : null;
}

export interface McpConnectFailure {
  readonly message: string;
  readonly code: string | null;
}

export function mcpConnectFailure(
  code: string | null,
  detail: { readonly desktopSignIn?: boolean } = {},
): McpConnectFailure {
  return {
    message:
      code === ACCOUNT_MCP_SIGN_IN_UNAVAILABLE
        ? mcpSignInUnavailableMessage(detail.desktopSignIn === true, 'web')
        : mcpConnectErrorMessage(code),
    code,
  };
}

interface McpConnectFailureTextProps {
  failure: McpConnectFailure;
}

export function McpConnectFailureText({
  failure,
}: McpConnectFailureTextProps): JSX.Element {
  return (
    <span
      title={mcpConnectErrorCodeTitle(failure.code)}
      data-mcp-error-code={failure.code ?? undefined}
    >
      {failure.message}
    </span>
  );
}

let consumedCallback: { href: string; params: McpCallbackParams } | null = null;
const callbackListeners = new Set<() => void>();

function subscribeCallback(listener: () => void): () => void {
  callbackListeners.add(listener);
  return (): void => {
    callbackListeners.delete(listener);
  };
}

function callbackSnapshot(): McpCallbackParams {
  return consumedCallback?.params ?? NO_CALLBACK;
}

function serverCallbackSnapshot(): McpCallbackParams {
  return NO_CALLBACK;
}

export function dismissMcpCallbackFailure(failure: McpCallbackFailure): void {
  if (consumedCallback === null || consumedCallback.params.failure !== failure)
    return;
  consumedCallback = {
    href: consumedCallback.href,
    params: { ...consumedCallback.params, failure: null },
  };
  for (const listener of callbackListeners) listener();
}

function reportCallbackFailure(failure: McpCallbackFailure): void {
  consumedCallback = {
    href: window.location.href,
    params: { connected: false, failure },
  };
  for (const listener of callbackListeners) listener();
}

let reportedCompletion: McpConnectionCompletion | null = null;

function reportCompletionFailure(completion: McpConnectionCompletion): void {
  if (
    completion.outcome !== 'error' ||
    completion === reportedCompletion ||
    !isOwnMcpSignInCompletion(completion)
  )
    return;
  reportedCompletion = completion;
  reportCallbackFailure({
    code: completion.code,
    serverKey: completion.server,
    ...(completion.attemptId === undefined
      ? {}
      : { attemptId: completion.attemptId }),
  });
}

function consumeCallbackParams(): McpCallbackParams {
  const before = callbackSnapshot();
  const url = new URL(window.location.href);
  if (CALLBACK_PARAMS.some((name) => url.searchParams.has(name))) {
    const code = mcpErrorCode(url.searchParams.get('mcp_error'));
    const serverKey = url.searchParams.get('mcp_error_server') ?? '';
    const params: McpCallbackParams = {
      connected: url.searchParams.has('mcp_connected'),
      failure:
        code === null
          ? null
          : {
              code,
              serverKey:
                serverKey === '' || serverKey.length > 256 ? null : serverKey,
            },
    };
    for (const name of CALLBACK_PARAMS) url.searchParams.delete(name);
    window.history.replaceState(window.history.state, '', url);
    consumedCallback = { href: url.href, params };
  } else if (consumedCallback !== null && consumedCallback.href !== url.href) {
    consumedCallback = null;
  }
  const after = callbackSnapshot();
  if (after !== before) for (const listener of callbackListeners) listener();
  return after;
}

export function useMcpCallbackFailure(): McpCallbackFailure | null {
  return useSyncExternalStore(
    subscribeCallback,
    callbackSnapshot,
    serverCallbackSnapshot,
  ).failure;
}

export function useMcpCatalogRefresh(
  enabled: boolean,
  refresh?: (completion?: McpConnectionCompletion) => void | Promise<void>,
  ignoreUnattributedInvalidState = false,
): McpCallbackFailure | null {
  const { failure } = useSyncExternalStore(
    subscribeCallback,
    callbackSnapshot,
    serverCallbackSnapshot,
  );
  useEffect(() => {
    const params = consumeCallbackParams();
    const onComplete = (completion?: McpConnectionCompletion): void => {
      if (enabled && refresh)
        void Promise.resolve(refresh(completion)).catch(() => undefined);
    };
    const onFocus = (): void => onComplete();
    const unsubscribe = subscribeMcpConnectionCompletions((completion) => {
      if (
        !ignoreUnattributedInvalidState ||
        completion.outcome !== 'error' ||
        completion.code !== 'invalid_state' ||
        completion.attemptId !== undefined
      )
        reportCompletionFailure(completion);
      onComplete(completion);
    });
    if (!enabled || !refresh) return unsubscribe;
    window.addEventListener('focus', onFocus);
    if (params.connected) onComplete();
    return () => {
      window.removeEventListener('focus', onFocus);
      unsubscribe();
    };
  }, [enabled, ignoreUnattributedInvalidState, refresh]);
  return failure;
}

interface AccountMcpCatalogRefreshProps {
  enabled: boolean;
  onRefresh?: () => void | Promise<void>;
}

export function AccountMcpCatalogRefresh({
  enabled,
  onRefresh,
}: AccountMcpCatalogRefreshProps): JSX.Element {
  useMcpCatalogRefresh(enabled, onRefresh);
  return <></>;
}

export function useAccountMcpSeam(
  onCatalogRefresh?: () => void | Promise<void>,
): AccountMcpSeam {
  return useMemo(
    () => ({
      toolsEditor: AccountMcpToolsEditor,
      catalogRefresh: AccountMcpCatalogRefresh,
      onCatalogRefresh,
    }),
    [onCatalogRefresh],
  );
}

export function accountMcpConnectionRequiresAuth(
  metadata: Pick<
    RemoteControlMcpConnectionMetadata,
    'connectionId' | 'authMode' | 'connectionRequiresAuth'
  >,
): boolean | undefined {
  if (metadata.connectionId !== undefined && metadata.authMode !== undefined)
    return metadata.authMode !== 'NONE';
  return metadata.connectionRequiresAuth;
}

export interface AccountMcpConnectionTarget {
  readonly key: string;
  readonly serverKey: string;
  readonly configId: string;
  readonly connectionState: RemoteControlMcpConnectionMetadata['connectionState'];
  readonly connectionRequiresAuth?: boolean;
  readonly authMode?: RemoteControlMcpConnectionMetadata['authMode'];
  readonly customUrl?: string;
  readonly displayName?: string;
  readonly label?: string;
  readonly addAccount?: true;
  readonly placementAttemptId?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly endpointOptions?: readonly CuratedMcpUrlOption[];
  readonly endpointChoiceRequired?: boolean;
}

export interface AccountMcpStartCredentials {
  readonly bearerToken?: string;
  readonly oauthClient?: {
    readonly clientId: string;
    readonly clientSecret?: string;
  };
  readonly endpointUrl?: string;
}

export type AccountMcpStartOutcome =
  | {
      readonly kind: 'connected';
      readonly server?: {
        readonly serverKey: string;
        readonly configId: string;
      };
    }
  | { readonly kind: 'authorizing'; readonly authorizationUrl: string }
  | { readonly kind: 'token_required' }
  | {
      readonly kind: 'client_required';
      readonly clientSetup: AccountMcpClientSetup;
    }
  | {
      readonly kind: 'failed';
      readonly code: string | null;
      readonly recoveringAdd?: true;
      readonly header?: string;
    };

export interface AccountMcpConnectionRowState {
  readonly attemptId: string | null;
  readonly busy: boolean;
  readonly error: string | null;
  readonly errorCode: string | null;
  readonly authorizationUrl: string | null;
  readonly pending: boolean;
  readonly needsToken: boolean;
  readonly bearerToken: string;
  readonly clientSetup: AccountMcpClientSetup | null;
  readonly needsClient: boolean;
  readonly oauthClientId: string;
  readonly oauthClientSecret: string;
  readonly needsEndpoint: boolean;
  readonly endpointOptions: readonly CuratedMcpUrlOption[];
  readonly endpointUrl: string;
  readonly canStart: boolean;
}

export interface AccountMcpBlockedPopupReturn {
  readonly returnTo: string;
  readonly discard: () => void;
}

export type AccountMcpBlockedPopupPlan = AccountMcpBlockedPopupReturn | 'stay';

const NO_START_REQUESTS: ReadonlySet<string> = new Set();
const noStartRequestsSnapshot = (): ReadonlySet<string> => NO_START_REQUESTS;
const NO_ATTEMPTS: ReturnType<AccountMcpStartRequests['getAttempts']> =
  new Map();
const noAttemptsSnapshot = (): typeof NO_ATTEMPTS => NO_ATTEMPTS;

export interface AccountMcpConnectionStartOptions {
  readonly shared?: boolean;
  readonly onAttemptStarted?: (
    key: string,
    attemptId: string | undefined,
  ) => void;
  readonly watchAuthorization?: boolean;
  readonly cancelOnUnmount?: boolean;
  readonly startRequests?: AccountMcpStartRequests;
  readonly onAuthorizationEnded?: (
    key: string,
    attemptId: string | undefined,
  ) => void;
  readonly blockedPopupReturn?: () => AccountMcpBlockedPopupPlan | null;
  readonly navigate?: (url: string) => void;
}

export interface AccountMcpOAuthClientDraft {
  readonly clientId?: string;
  readonly clientSecret?: string;
}

export interface AccountMcpConnectionStart {
  readonly stateFor: (
    target: AccountMcpConnectionTarget,
  ) => AccountMcpConnectionRowState;
  readonly start: (
    target: AccountMcpConnectionTarget,
    credentials?: AccountMcpStartCredentials,
  ) => Promise<AccountMcpStartOutcome>;
  readonly setBearerToken: (key: string, value: string) => void;
  readonly setOAuthClient: (
    key: string,
    draft: AccountMcpOAuthClientDraft,
  ) => void;
  readonly setEndpoint: (key: string, url: string) => void;
  readonly cancelAuthorization: (key: string) => void;
  readonly detach: (key: string) => void;
  readonly endAttempt: (attemptId: string) => void;
  readonly reset: (key: string) => void;
}

interface StartRowState {
  readonly busy: boolean;
  readonly error: McpConnectFailure | null;
  readonly authorizationUrl: string | null;
  readonly requiresToken: boolean;
  readonly bearerToken: string;
  readonly clientSetup: AccountMcpClientSetup | null;
  readonly oauthClientId: string;
  readonly oauthClientSecret: string;
  readonly attemptId: string | null;
  readonly endpointRequired: boolean;
  readonly endpointUrl: string;
}

const IDLE_ROW: StartRowState = {
  busy: false,
  error: null,
  authorizationUrl: null,
  requiresToken: false,
  bearerToken: '',
  clientSetup: null,
  oauthClientId: '',
  oauthClientSecret: '',
  attemptId: null,
  endpointRequired: false,
  endpointUrl: '',
};

const NO_ENDPOINT_OPTIONS: readonly CuratedMcpUrlOption[] = [];

type ConnectionState = RemoteControlMcpConnectionMetadata['connectionState'];

class StartFailure extends Error {
  constructor(
    readonly code: string | null,
    readonly header?: string,
    readonly desktopSignIn?: boolean,
  ) {
    super(code ?? 'connection_failed');
  }
}

async function readFailureCode(response: Response): Promise<{
  configurationRequired: boolean;
  code: string | null;
  header?: string;
  clientSetup?: AccountMcpClientSetup;
  desktopSignIn?: boolean;
}> {
  try {
    const body: {
      error?: unknown;
      code?: unknown;
      header?: unknown;
      clientSetup?: unknown;
      desktopSignIn?: unknown;
    } = await response.json();
    const code = mcpErrorCode(body.code);
    const clientSetup =
      code === ACCOUNT_MCP_CLIENT_CREDENTIALS_REQUIRED
        ? parseAccountMcpClientSetup(body.clientSetup)
        : null;
    return {
      configurationRequired: body.error === 'configuration_required',
      code,
      ...(typeof body.header === 'string' && body.header.length <= 256
        ? { header: body.header }
        : {}),
      ...(clientSetup ? { clientSetup } : {}),
      ...(code === ACCOUNT_MCP_SIGN_IN_UNAVAILABLE
        ? { desktopSignIn: body.desktopSignIn === true }
        : {}),
    };
  } catch {
    return { configurationRequired: false, code: null };
  }
}

function rowNeedsToken(
  row: StartRowState,
  target: AccountMcpConnectionTarget,
): boolean {
  return (
    row.requiresToken ||
    ((target.connectionState === 'reauth_required' ||
      target.connectionState === 'not_connected') &&
      target.connectionRequiresAuth === true &&
      target.authMode === 'BEARER')
  );
}

function rowNeedsEndpoint(
  row: StartRowState,
  target: AccountMcpConnectionTarget,
): boolean {
  return (
    target.customUrl === undefined &&
    (target.endpointOptions?.length ?? 0) > 0 &&
    (target.endpointChoiceRequired === true || row.endpointRequired)
  );
}

function rowEndpointUrl(
  row: StartRowState,
  target: AccountMcpConnectionTarget,
): string | null {
  return target.endpointOptions?.some(
    (option) => option.url === row.endpointUrl,
  )
    ? row.endpointUrl
    : null;
}

function rowNeedsClient(row: StartRowState): boolean {
  return (
    row.clientSetup !== null && mcpClientSetupCollectsClient(row.clientSetup)
  );
}

function rowOAuthClient(
  row: StartRowState,
): AccountMcpStartCredentials['oauthClient'] | null {
  const setup = row.clientSetup;
  if (setup === null || !mcpClientSetupCollectsClient(setup)) return null;
  const clientId = row.oauthClientId.trim();
  const clientSecret = setup.clientSecretAccepted ? row.oauthClientSecret : '';
  if (clientId === '') return null;
  if (setup.clientSecretRequired && clientSecret.trim() === '') return null;
  return clientSecret.trim() === '' ? { clientId } : { clientId, clientSecret };
}

type StartRows = Readonly<Record<string, StartRowState>>;
type ConnectionStateChange = readonly [key: string, state: ConnectionState];

const NO_ROWS: StartRows = {};

const sharedRows = createMcpSignInRowStore<StartRowState>();

function noRowsSnapshot(): StartRows {
  return NO_ROWS;
}

function subscribeNothing(): () => void {
  return noop;
}

function noop(): void {}

function rowsAfterStateChanges(
  rows: StartRows,
  changes: readonly ConnectionStateChange[],
): StartRows {
  let next = rows;
  for (const [key, state] of changes) {
    const row = next[key];
    if (row === undefined) continue;
    if (state === 'connected' || state === 'not_connected')
      next = { ...next, [key]: { ...IDLE_ROW, busy: row.busy } };
    else if (state === 'reauth_required' && row.authorizationUrl !== null)
      next = { ...next, [key]: { ...row, authorizationUrl: null } };
  }
  return next;
}

function currentLocation(): string {
  return (
    window.location.pathname + window.location.search + window.location.hash
  );
}

function assignLocation(url: string): void {
  window.location.assign(url);
}

export function useAccountMcpConnectionStart(
  targets: readonly AccountMcpConnectionTarget[],
  onRefresh?: () => void | Promise<void>,
  options: AccountMcpConnectionStartOptions = {},
): AccountMcpConnectionStart {
  const shared = options.shared === true;
  const attempts = useRef(
    new Map<
      string,
      {
        attemptId: string | undefined;
        serverKey: string;
        cancel: (reason?: 'detach') => void;
        stopMonitor: () => void;
        endAuthorization: () => void;
      }
    >(),
  );
  const [localRows, setLocalRows] = useState<StartRows>(NO_ROWS);
  const sharedSnapshot = useSyncExternalStore(
    shared ? sharedRows.subscribe : subscribeNothing,
    shared ? sharedRows.getSnapshot : noRowsSnapshot,
    noRowsSnapshot,
  );
  const rows = shared ? sharedSnapshot : localRows;
  const pendingRequests = useSyncExternalStore(
    options.startRequests?.subscribe ?? subscribeNothing,
    options.startRequests?.getSnapshot ?? noStartRequestsSnapshot,
    noStartRequestsSnapshot,
  );
  const startAttempts = useSyncExternalStore(
    options.startRequests?.subscribe ?? subscribeNothing,
    options.startRequests?.getAttempts ?? noAttemptsSnapshot,
    noAttemptsSnapshot,
  );
  const setRows = useCallback(
    (update: (current: StartRows) => StartRows): void => {
      if (shared) sharedRows.update(update);
      else setLocalRows(update);
    },
    [shared],
  );
  const rowsRef = useRef(rows);
  const optionsRef = useRef(options);
  useEffect(() => {
    rowsRef.current = rows;
    optionsRef.current = options;
  });
  useLayoutEffect(
    () => () => {
      const { watchAuthorization, cancelOnUnmount } = optionsRef.current;
      if (watchAuthorization || cancelOnUnmount) {
        for (const attempt of attempts.current.values())
          attempt.cancel(cancelOnUnmount ? 'detach' : undefined);
        attempts.current.clear();
      }
    },
    [],
  );
  const [previousStates, setPreviousStates] = useState<
    Readonly<Record<string, ConnectionState>>
  >({});
  const changed = shared
    ? []
    : targets.filter(
        (target) => previousStates[target.key] !== target.connectionState,
      );
  if (changed.length > 0) {
    const nextStates = { ...previousStates };
    for (const target of changed)
      nextStates[target.key] = target.connectionState;
    setPreviousStates(nextStates);
    setLocalRows(
      rowsAfterStateChanges(
        localRows,
        changed.map((target) => [target.key, target.connectionState]),
      ),
    );
  }
  const seenStatesRef = useRef<Record<string, ConnectionState>>({});
  useEffect(() => {
    if (!shared) return;
    const seen = seenStatesRef.current;
    const changes: ConnectionStateChange[] = [];
    for (const target of targets) {
      const before = seen[target.key];
      seen[target.key] = target.connectionState;
      if (
        before === undefined
          ? target.connectionState === 'connected'
          : before !== target.connectionState
      )
        changes.push([target.key, target.connectionState]);
    }
    if (changes.length > 0)
      sharedRows.update((current) => rowsAfterStateChanges(current, changes));
  }, [shared, targets]);
  const updateRow = useCallback(
    (key: string, patch: Partial<StartRowState>): void => {
      setRows((current) => ({
        ...current,
        [key]: { ...(current[key] ?? IDLE_ROW), ...patch },
      }));
    },
    [setRows],
  );
  const waitingAttempts = useMemo(
    () =>
      Object.values(rows).flatMap((row) =>
        row.authorizationUrl !== null && row.attemptId !== null
          ? [row.attemptId]
          : [],
      ),
    [rows],
  );
  useEffect(() => holdMcpSignInWaits(waitingAttempts), [waitingAttempts]);
  const stateFor = useCallback(
    (target: AccountMcpConnectionTarget): AccountMcpConnectionRowState => {
      const row = rows[target.key] ?? IDLE_ROW;
      const needsToken = rowNeedsToken(row, target);
      const needsClient = rowNeedsClient(row);
      const needsEndpoint = rowNeedsEndpoint(row, target);
      const pending = row.authorizationUrl !== null;
      const busy =
        row.busy ||
        (pendingRequests.size > 0 &&
          pendingRequests.has(accountMcpStartRequestKey(target)));
      return {
        attemptId: row.attemptId,
        busy,
        error: row.error?.message ?? null,
        errorCode: row.error?.code ?? null,
        authorizationUrl: row.authorizationUrl,
        pending,
        needsToken,
        bearerToken: row.bearerToken,
        clientSetup: row.clientSetup,
        needsClient,
        oauthClientId: row.oauthClientId,
        oauthClientSecret: row.oauthClientSecret,
        needsEndpoint,
        endpointOptions: target.endpointOptions ?? NO_ENDPOINT_OPTIONS,
        endpointUrl: row.endpointUrl,
        canStart:
          !busy &&
          !pending &&
          startAttempts.get(
            accountMcpStartRequestKey({
              serverKey: target.serverKey,
              configId: target.configId,
            }),
          )?.afterRead === undefined &&
          (!needsToken || row.bearerToken.trim() !== '') &&
          (!needsClient || rowOAuthClient(row) !== null) &&
          (!needsEndpoint || rowEndpointUrl(row, target) !== null),
      };
    },
    [startAttempts, pendingRequests, rows],
  );
  const startConnection = useCallback(
    async (
      target: AccountMcpConnectionTarget,
      credentials?: AccountMcpStartCredentials,
      settleRequest?: () => void,
    ): Promise<AccountMcpStartOutcome> => {
      const { key } = target;
      const startOptions = optionsRef.current;
      attempts.current
        .get(key)
        ?.cancel(startOptions.startRequests ? 'detach' : undefined);
      const row =
        (shared ? sharedRows.getSnapshot() : rowsRef.current)[key] ?? IDLE_ROW;
      const bearerToken =
        credentials?.bearerToken ??
        (rowNeedsToken(row, target) ? row.bearerToken : undefined);
      const oauthClient =
        credentials?.oauthClient ??
        (bearerToken === undefined ? rowOAuthClient(row) : null) ??
        undefined;
      const chosenEndpoint = target.endpointOptions?.some(
        (option) => option.url === credentials?.endpointUrl,
      )
        ? credentials?.endpointUrl
        : undefined;
      const endpointUrl =
        chosenEndpoint ??
        (rowNeedsEndpoint(row, target)
          ? (rowEndpointUrl(row, target) ?? undefined)
          : undefined);
      let outcome: AccountMcpStartOutcome = { kind: 'connected' };
      const startedAt = Date.now();
      const attemptId =
        bearerToken === undefined
          ? startMcpSignInAttempt({
              serverKey: target.serverKey,
              configId: target.configId,
            })
          : undefined;
      if (target.customUrl === undefined)
        webMcpSignInPlacements.noteSignInStart({
          serverKey: target.serverKey,
          configId: target.configId,
          attemptId: target.placementAttemptId ?? null,
        });
      updateRow(key, {
        busy: true,
        error: null,
        ...(startOptions.startRequests ? { authorizationUrl: null } : {}),
      });
      const wantsTab =
        target.connectionRequiresAuth !== false && bearerToken === undefined;
      const tab = wantsTab ? window.open('about:blank', '_blank') : null;
      if (tab) tab.opener = null;
      let cancelled = false;
      let tabHandedOff = false;
      let monitor: ReturnType<typeof setInterval> | undefined;
      const stopMonitor = (): void => {
        if (monitor !== undefined) clearInterval(monitor);
      };
      const attempt = {
        attemptId,
        serverKey: target.serverKey,
        stopMonitor,
        endAuthorization: (): void => {
          if (attemptId)
            startOptions.startRequests?.endAuthorization(
              target.serverKey,
              target.configId,
              attemptId,
            );
        },
        cancel: (reason?: 'detach'): void => {
          cancelled = true;
          stopMonitor();
          if (reason === 'detach' && !tabHandedOff && attemptId !== undefined)
            ignoreMcpSignInFailure(attemptId);
          if (reason !== 'detach' || !tabHandedOff) tab?.close();
        },
      };
      attempts.current.set(key, attempt);
      startOptions.onAttemptStarted?.(key, attemptId);
      const watchAuthorization = (waitMs: number): void => {
        const began = Date.now();
        monitor = setInterval(() => {
          if (attempts.current.get(key) !== attempt) {
            stopMonitor();
            return;
          }
          const expired = Date.now() - began >= waitMs;
          if (tab?.closed || expired) {
            attempt.cancel();
            attempts.current.delete(key);
            updateRow(key, {
              busy: false,
              authorizationUrl: null,
              ...(expired && startOptions.startRequests
                ? { error: mcpConnectFailure('invalid_state') }
                : {}),
            });
            attempt.endAuthorization();
            startOptions.onAuthorizationEnded?.(key, attemptId);
          }
        }, 500);
      };
      if (startOptions.watchAuthorization) watchAuthorization(120_000);
      const blockedPlan =
        wantsTab && tab === null
          ? (startOptions.blockedPopupReturn?.() ?? null)
          : null;
      const stay = blockedPlan === 'stay';
      const blockedReturn = stay ? null : blockedPlan;
      let navigating = false;
      let connectedNow = false;
      let acknowledged: ReturnType<typeof acknowledgeAccountMcpStart> = null;
      try {
        const request: RequestInit = {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...(target.customUrl === undefined
              ? { serverKey: target.serverKey }
              : {
                  customUrl: target.customUrl,
                  ...(target.displayName === undefined
                    ? {}
                    : { displayName: target.displayName }),
                  ...(target.headers === undefined ||
                  Object.keys(target.headers).length === 0
                    ? {}
                    : { headers: target.headers }),
                }),
            configId: target.configId,
            ...(target.label === undefined ? {} : { label: target.label }),
            ...(bearerToken === undefined ? {} : { bearerToken }),
            ...(bearerToken === undefined && oauthClient
              ? { oauthClient }
              : {}),
            ...(endpointUrl === undefined ? {} : { endpointUrl }),
            returnTo: blockedReturn?.returnTo ?? currentLocation(),
            ...(attemptId === undefined ? {} : { attemptId }),
          }),
        };
        const readStart = async (signal?: AbortSignal) => {
          const response = await fetchBackendUrl('/cloud/mcp-connections', {
            ...request,
            signal,
          }).catch(() => {
            throw new StartFailure('network_error');
          });
          if (!response.ok)
            return {
              ok: false as const,
              failure: await readFailureCode(response),
            };
          const result: AccountMcpStartData = await response
            .json()
            .catch(() => {
              throw new StartFailure('network_error');
            });
          return { ok: true as const, result };
        };
        const received = startOptions.startRequests
          ? await withDeadline(30_000, undefined, readStart)
          : await readStart();
        if (cancelled && !startOptions.cancelOnUnmount)
          return { kind: 'failed', code: null };
        if (!received.ok) {
          const { failure } = received;
          if (cancelled) return { kind: 'failed', code: null };
          if (failure.configurationRequired) {
            tab?.close();
            updateRow(key, { requiresToken: true });
            return { kind: 'token_required' };
          }
          if (failure.clientSetup) {
            tab?.close();
            updateRow(key, {
              clientSetup: failure.clientSetup,
              requiresToken: !mcpClientSetupCollectsClient(failure.clientSetup),
            });
            return {
              kind: 'client_required',
              clientSetup: failure.clientSetup,
            };
          }
          if (
            failure.code === ACCOUNT_MCP_ENDPOINT_REQUIRED &&
            (target.endpointOptions?.length ?? 0) > 0 &&
            target.customUrl === undefined
          ) {
            tab?.close();
            updateRow(key, { endpointRequired: true });
            return { kind: 'failed', code: failure.code };
          }
          throw new StartFailure(
            failure.code,
            failure.header,
            failure.desktopSignIn,
          );
        }
        const { result } = received;
        if (!cancelled) {
          updateRow(key, {
            bearerToken: '',
            clientSetup: null,
            oauthClientId: '',
            oauthClientSecret: '',
          });
        }
        acknowledged = acknowledgeAccountMcpStart(
          startOptions.startRequests,
          target,
          result,
          attemptId,
        );
        if (result.authorizationUrl) {
          if (cancelled) {
            if (acknowledged !== 'saved-add')
              void startOptions.startRequests
                ?.refreshCatalog()
                .catch(() => undefined);
            return { kind: 'failed', code: null };
          }
          outcome = {
            kind: 'authorizing',
            authorizationUrl: result.authorizationUrl,
          };
          updateRow(key, {
            authorizationUrl: result.authorizationUrl,
            attemptId: attemptId ?? null,
          });
          if (tab) {
            tab.location.href = result.authorizationUrl;
            tabHandedOff = true;
          } else if (wantsTab && !stay) {
            navigating = true;
            (startOptions.navigate ?? assignLocation)(result.authorizationUrl);
          }
          if (
            startOptions.startRequests &&
            !startOptions.watchAuthorization &&
            !navigating
          )
            watchAuthorization(MCP_OAUTH_FLOW_TTL_MS);
        } else {
          tab?.close();
          connectedNow = true;
          const serverKey = result.connection?.serverKey;
          const configId = result.connection?.configId;
          if (typeof serverKey === 'string' && typeof configId === 'string')
            outcome = { kind: 'connected', server: { serverKey, configId } };
          noteOwnMcpConnected(
            typeof serverKey === 'string' ? serverKey : target.serverKey,
            typeof configId === 'string' ? configId : target.configId,
            startedAt,
          );
          window.dispatchEvent(
            new Event(ACCOUNT_MCP_CONNECTIONS_CHANGED_EVENT),
          );
        }
      } catch (error) {
        tab?.close();
        const code =
          error instanceof StartFailure
            ? error.code
            : error instanceof SafeFetchTimeoutError
              ? 'network_error'
              : null;
        if (
          code === 'network_error' &&
          target.addAccount &&
          startOptions.startRequests
        ) {
          startOptions.startRequests.recordSavedAdd(
            target.serverKey,
            target.configId,
            true,
          );
          return { kind: 'failed', code, recoveringAdd: true };
        }
        if (cancelled) return { kind: 'failed', code: null };
        const header = error instanceof StartFailure ? error.header : undefined;
        const desktopSignIn =
          error instanceof StartFailure ? error.desktopSignIn : undefined;
        updateRow(key, {
          error: mcpConnectFailure(
            code,
            desktopSignIn === undefined ? {} : { desktopSignIn },
          ),
          ...(code === ACCOUNT_MCP_SIGN_IN_UNAVAILABLE
            ? { clientSetup: null, requiresToken: false }
            : {}),
        });
        return header === undefined
          ? { kind: 'failed', code }
          : { kind: 'failed', code, header };
      } finally {
        if (!navigating) blockedReturn?.discard();
        if (!connectedNow && !cancelled) updateRow(key, { busy: false });
        if (startOptions.startRequests && acknowledged === null && attemptId)
          ignoreMcpSignInFailure(attemptId);
        if (outcome.kind !== 'authorizing') {
          stopMonitor();
          if (attempts.current.get(key) === attempt)
            attempts.current.delete(key);
        }
        settleRequest?.();
      }
      try {
        if (startOptions.startRequests) {
          if (acknowledged !== 'saved-add')
            await startOptions.startRequests.refreshCatalog();
        } else {
          await onRefresh?.();
        }
      } catch {}
      if (connectedNow && !cancelled) updateRow(key, { busy: false });
      return outcome;
    },
    [onRefresh, shared, updateRow],
  );
  const start = useCallback(
    async (
      target: AccountMcpConnectionTarget,
      credentials?: AccountMcpStartCredentials,
    ): Promise<AccountMcpStartOutcome> => {
      const requests = options.startRequests;
      if (!requests) return startConnection(target, credentials);
      const release = requests.claim(
        accountMcpStartRequestKey(target),
        accountMcpStartRequestKey({
          serverKey: target.serverKey,
          configId: target.configId,
        }),
      );
      if (!release) return { kind: 'failed', code: null };
      try {
        return await startConnection(target, credentials, release);
      } finally {
        release();
      }
    },
    [options.startRequests, startConnection],
  );
  const setBearerToken = useCallback(
    (key: string, value: string): void =>
      updateRow(key, { bearerToken: value }),
    [updateRow],
  );
  const setOAuthClient = useCallback(
    (key: string, draft: AccountMcpOAuthClientDraft): void =>
      updateRow(key, {
        ...(draft.clientId === undefined
          ? {}
          : { oauthClientId: draft.clientId }),
        ...(draft.clientSecret === undefined
          ? {}
          : { oauthClientSecret: draft.clientSecret }),
      }),
    [updateRow],
  );
  const setEndpoint = useCallback(
    (key: string, url: string): void => updateRow(key, { endpointUrl: url }),
    [updateRow],
  );
  const cancelAuthorization = useCallback(
    (key: string): void => {
      attempts.current.get(key)?.cancel();
      attempts.current.delete(key);
      updateRow(key, { busy: false, authorizationUrl: null });
    },
    [updateRow],
  );
  const detach = useCallback(
    (key: string): void => {
      const attempt = attempts.current.get(key);
      if (attempt === undefined) return;
      attempt.cancel('detach');
      attempts.current.delete(key);
      updateRow(key, { busy: false, authorizationUrl: null });
    },
    [updateRow],
  );
  const endAttempt = useCallback(
    (attemptId: string): void =>
      setRows((current) => {
        let next = current;
        for (const [key, row] of Object.entries(current))
          if (row.attemptId === attemptId && row.authorizationUrl !== null)
            next = { ...next, [key]: { ...row, authorizationUrl: null } };
        return next;
      }),
    [setRows],
  );
  useEffect(() => {
    const requests = options.startRequests;
    if (!requests) return;
    return subscribeMcpConnectionCompletions((completion) => {
      if (completion.attemptId === undefined) return;
      if (completion.outcome === 'connected')
        requests.reconcileCompletion(completion.server, completion.attemptId);
      for (const [key, attempt] of attempts.current) {
        if (
          attempt.attemptId !== completion.attemptId ||
          (completion.server !== null &&
            completion.server !== attempt.serverKey)
        )
          continue;
        if (
          completion.outcome === 'error' &&
          completion.code === 'invalid_state'
        ) {
          requests.reconcileCompletion(attempt.serverKey, completion.attemptId);
          void requests.refreshForCatalogEvent(completion);
          break;
        }
        attempt.stopMonitor();
        if (completion.outcome === 'error') attempt.endAuthorization();
        attempts.current.delete(key);
        endAttempt(completion.attemptId);
        break;
      }
    });
  }, [endAttempt, options.startRequests]);
  const reset = useCallback(
    (key: string): void =>
      setRows((current) => {
        const row = current[key];
        if (row === undefined) return current;
        return { ...current, [key]: { ...IDLE_ROW, busy: row.busy } };
      }),
    [setRows],
  );
  return useMemo(
    () => ({
      stateFor,
      start,
      setBearerToken,
      setOAuthClient,
      setEndpoint,
      cancelAuthorization,
      detach,
      endAttempt,
      reset,
    }),
    [
      cancelAuthorization,
      detach,
      endAttempt,
      reset,
      setBearerToken,
      setEndpoint,
      setOAuthClient,
      start,
      stateFor,
    ],
  );
}

export function accountMcpTargetFromEntry(
  entry: RemoteControlPluginCatalogUnifiedEntry,
): AccountMcpConnectionTarget | null {
  const ref =
    entry.selectionRef.type === 'mcp-server' ? entry.selectionRef : null;
  if (entry.connectionState === undefined || ref === null) return null;
  return {
    key: entry.id,
    serverKey: ref.serverId,
    configId: ref.configId,
    connectionState: entry.connectionState,
    connectionRequiresAuth: accountMcpConnectionRequiresAuth(entry),
    authMode: entry.authMode,
  };
}

const UNNAMED_SERVER = 'This server';

interface AccountMcpClientFieldsProps {
  readonly serverName?: string;
  readonly row: AccountMcpConnectionRowState;
  readonly onChange: (draft: AccountMcpOAuthClientDraft) => void;
  readonly compact?: boolean;
}

export function AccountMcpClientFields({
  serverName,
  row,
  onChange,
  compact = false,
}: AccountMcpClientFieldsProps): JSX.Element | null {
  const setup = row.clientSetup;
  if (setup === null) return null;
  const density = compact ? 'compact' : 'default';
  return (
    <div className="flex flex-col gap-2">
      <McpClientSetupDetails
        serverName={serverName ?? UNNAMED_SERVER}
        redirectUri={setup.redirectUri}
        {...(setup.docsUrl ? { docsUrl: setup.docsUrl } : {})}
        clientSecretRequired={setup.clientSecretRequired}
        clientSecretAccepted={setup.clientSecretAccepted}
        registrationRefused={setup.registrationRefused === true}
        dataTestId="account-mcp-client-setup"
      />
      {row.needsClient && (
        <>
          <FormField label="OAuth client ID">
            {(control) => (
              <TextInput
                {...control}
                density={density}
                type="text"
                autoComplete="off"
                spellCheck={false}
                value={row.oauthClientId}
                onChange={(event): void =>
                  onChange({ clientId: event.target.value })
                }
                data-testid="account-mcp-client-id"
              />
            )}
          </FormField>
          {setup.clientSecretAccepted && (
            <FormField
              label="OAuth client secret"
              description={setup.clientSecretRequired ? undefined : 'Optional.'}
            >
              {(control) => (
                <TextInput
                  {...control}
                  density={density}
                  type="password"
                  autoComplete="off"
                  value={row.oauthClientSecret}
                  onChange={(event): void =>
                    onChange({ clientSecret: event.target.value })
                  }
                  data-testid="account-mcp-client-secret"
                />
              )}
            </FormField>
          )}
        </>
      )}
    </div>
  );
}

interface AccountMcpEndpointFieldsProps {
  readonly serverName?: string;
  readonly row: AccountMcpConnectionRowState;
  readonly onChange: (url: string) => void;
}

export function AccountMcpEndpointFields({
  serverName,
  row,
  onChange,
}: AccountMcpEndpointFieldsProps): JSX.Element | null {
  const id = useId();
  if (!row.needsEndpoint) return null;
  const hintId = `${id}-hint`;
  return (
    <fieldset
      className="flex flex-col gap-2"
      aria-describedby={hintId}
      data-testid="account-mcp-endpoint"
    >
      <legend className="text-xs font-medium fg-primary">Endpoint</legend>
      <p id={hintId} className="text-xs fg-secondary">
        {serverName === undefined
          ? 'Choose the endpoint your account uses.'
          : `Choose the endpoint your ${serverName} account uses.`}
      </p>
      {row.endpointOptions.map((option, index): JSX.Element => {
        const labelId = `${id}-option-${index}`;
        const descriptionId = `${labelId}-description`;
        return (
          <ChoiceField
            key={option.url}
            kind="radio"
            name={`${id}-endpoint`}
            value={option.url}
            checked={row.endpointUrl === option.url}
            onChange={(): void => onChange(option.url)}
            aria-labelledby={labelId}
            aria-describedby={option.description ? descriptionId : undefined}
            data-testid="account-mcp-endpoint-option"
            label={<span id={labelId}>{option.label}</span>}
            description={
              option.description ? (
                <span id={descriptionId}>{option.description}</span>
              ) : undefined
            }
          />
        );
      })}
    </fieldset>
  );
}

interface AccountMcpConnectionControlProps {
  readonly connection: AccountMcpConnectionStart;
  readonly target: AccountMcpConnectionTarget;
}

function canStartOnWeb(target: AccountMcpConnectionTarget): boolean {
  return (
    target.connectionState !== 'connected' &&
    target.connectionState !== 'desktop_only'
  );
}

interface AccountMcpConnectionFieldsProps extends AccountMcpConnectionControlProps {
  readonly tokenHint?: ReactNode;
  readonly serverName?: string;
}

export function AccountMcpConnectionFields({
  connection,
  target,
  tokenHint,
  serverName,
}: AccountMcpConnectionFieldsProps): JSX.Element | null {
  if (!canStartOnWeb(target)) return null;
  const row = connection.stateFor(target);
  if (
    row.clientSetup === null &&
    !row.needsEndpoint &&
    !row.needsToken &&
    row.error === null
  )
    return null;
  return (
    <div className="flex flex-col gap-2">
      <AccountMcpClientFields
        {...(serverName === undefined ? {} : { serverName })}
        row={row}
        onChange={(draft): void => connection.setOAuthClient(target.key, draft)}
      />
      <AccountMcpEndpointFields
        {...(serverName === undefined ? {} : { serverName })}
        row={row}
        onChange={(url): void => connection.setEndpoint(target.key, url)}
      />
      {row.needsToken && row.clientSetup === null && tokenHint}
      {row.needsToken && (
        <FormField label="Access token">
          {(control) => (
            <TextInput
              {...control}
              type="password"
              autoComplete="off"
              value={row.bearerToken}
              onChange={(event) =>
                connection.setBearerToken(target.key, event.target.value)
              }
              data-testid="account-mcp-token"
            />
          )}
        </FormField>
      )}
      {row.error && (
        <p
          role="status"
          title={mcpConnectErrorCodeTitle(row.errorCode)}
          className="text-xs"
          data-mcp-error-code={row.errorCode ?? undefined}
        >
          <StatusLabel>{row.error}</StatusLabel>
        </p>
      )}
    </div>
  );
}

export function AccountMcpConnectionButtons({
  connection,
  target,
  serverName,
  size = 'md',
  renderPrimaryAction,
}: AccountMcpConnectionControlProps & {
  readonly serverName?: string;
  readonly size?: ButtonSize;
  readonly renderPrimaryAction?: (action: {
    onInstall: () => void;
    disabled: boolean;
    busy: boolean;
    busyLabel: string;
  }) => ReactNode;
}): JSX.Element | null {
  if (!canStartOnWeb(target)) return null;
  const row = connection.stateFor(target);
  const primary = renderPrimaryAction?.({
    onInstall: (): void => {
      void connection.start(target);
    },
    disabled: !row.canStart,
    busy: row.busy || row.authorizationUrl !== null,
    busyLabel:
      row.authorizationUrl !== null
        ? `${MCP_SIGN_IN_WAITING_LABEL}…`
        : 'Connecting…',
  });
  if (row.authorizationUrl !== null)
    return (
      <>
        <McpSignInPendingActions
          reopenVariant={renderPrimaryAction ? 'secondary' : 'primary'}
          authorizationUrl={row.authorizationUrl}
          onCancel={(): void => connection.cancelAuthorization(target.key)}
          dataTestId="account-mcp-sign-in"
        />
        {primary}
      </>
    );
  const reauth = target.connectionState === 'reauth_required';
  return primary !== undefined ? (
    <>{primary}</>
  ) : (
    <McpConnectActionButton
      size={size}
      disabled={!row.canStart}
      data-testid="account-mcp-connect"
      serviceName={serverName}
      action={
        target.connectionRequiresAuth === false && !reauth
          ? 'enable'
          : reauth
            ? 'reconnect'
            : 'connect'
      }
      phase={row.busy ? 'connecting' : 'idle'}
      onClick={() => void connection.start(target)}
    />
  );
}

interface AccountMcpToolsEditorProps {
  entry: Pick<
    RemoteControlPluginCatalogUnifiedEntry,
    'connectionState' | 'connectionId' | 'enabledTools'
  > & { readonly id?: string };
  onRefresh?: () => void | Promise<void>;
}

export function AccountMcpToolsEditor({
  entry,
  onRefresh,
}: AccountMcpToolsEditorProps): JSX.Element | null {
  if (entry.connectionState !== 'connected' || !entry.connectionId) return null;
  if (entry.id !== undefined && isDesktopCatalogEntryId(entry.id)) return null;
  return (
    <ConnectedToolsEditor
      connectionId={entry.connectionId}
      enabledTools={entry.enabledTools ?? null}
      onRefresh={onRefresh}
    />
  );
}

function ConnectedToolsEditor({
  connectionId,
  enabledTools,
  onRefresh,
}: {
  connectionId: string;
  enabledTools: string[] | null;
  onRefresh?: () => void | Promise<void>;
}): JSX.Element {
  const loadTools = useCallback(
    () => fetchAccountMcpUpstreamTools(connectionId),
    [connectionId],
  );
  const saveTools = useCallback(
    (tools: string[] | null) => saveAccountMcpEnabledTools(connectionId, tools),
    [connectionId],
  );
  return (
    <McpToolSelection
      enabledTools={enabledTools}
      loadTools={loadTools}
      saveTools={saveTools}
      onSaved={onRefresh}
      onReauthRequired={onRefresh}
      dataTestId="account-mcp-tools"
    />
  );
}
