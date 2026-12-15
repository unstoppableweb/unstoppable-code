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

/** A failed OAuth callback, carried back on the URL by the callback route. */
export interface McpCallbackFailure {
  /** The broker's error code, e.g. `invalid_state`. */
  readonly code: string;
  /** The server the flow belonged to, when the route could recover it. */
  readonly serverKey: string | null;
  /**
   * The sign-in attempt this tab started that failed, when the sign-in tab
   * reported it over the completion channel and could name it (REG-3030).
   */
  readonly attemptId?: string;
}

interface McpCallbackParams {
  readonly connected: boolean;
  readonly failure: McpCallbackFailure | null;
}

const CALLBACK_PARAMS = ['mcp_connected', 'mcp_error', 'mcp_error_server'];
const NO_CALLBACK: McpCallbackParams = { connected: false, failure: null };

/** Accepts only code-shaped values; the URL is user-controlled. */
export function mcpErrorCode(value: unknown): string | null {
  return typeof value === 'string' && /^[a-z0-9_-]{1,64}$/i.test(value)
    ? value
    : null;
}

/**
 * A failed connect or OAuth callback: the plain sentence the user reads and
 * the broker's code, kept out of the sentence but at hand for debugging.
 */
export interface McpConnectFailure {
  readonly message: string;
  readonly code: string | null;
}

/**
 * The failure for `code`. A `sign_in_unavailable` refusal says whether a
 * desktop can sign in (`desktopSignIn`), which the web words as connecting
 * from the desktop app.
 */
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

/** A failure's sentence, with its code in the tooltip and a test hook. */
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

// More than one host on a page reads the callback outcome (the composer
// picker's refresh host, the Activity rail), so it lives in one module-level
// store: the first host to mount strips it from the URL, and every host on
// that page reads the same snapshot.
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

/**
 * Clears a reported callback failure for every host on the page, mounted now
 * or later, once the user has acted on it (the next connection attempt). The
 * store, not the hook instance, remembers the dismissal: OAuth finishes in
 * another tab, so this tab's URL never changes and a card that closes and
 * reopens would otherwise read the same failure again.
 */
export function dismissMcpCallbackFailure(failure: McpCallbackFailure): void {
  if (consumedCallback === null || consumedCallback.params.failure !== failure)
    return;
  consumedCallback = {
    href: consumedCallback.href,
    params: { ...consumedCallback.params, failure: null },
  };
  for (const listener of callbackListeners) listener();
}

/**
 * A failure the sign-in tab reported over the completion channel (REG-3030),
 * for a sign-in this tab started, or one naming no attempt while a sign-in
 * here waits. It is pinned to this page's URL like one read off the URL, so
 * it clears on navigation and until the next connection attempt dismisses it.
 */
function reportCallbackFailure(failure: McpCallbackFailure): void {
  consumedCallback = {
    href: window.location.href,
    params: { connected: false, failure },
  };
  for (const listener of callbackListeners) listener();
}

// Every host on the page hears each outcome, as one shared object, so the
// first to see a failure reports it once for all of them. Every open tab
// hears it too: only the one whose attempt failed reports it, or, for a
// failure naming no attempt, every tab with a sign-in of its own waiting.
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

/**
 * Refreshes the catalog as soon as a sign-in tab reports back over the
 * completion channel (REG-3030), and on window focus as a fallback, while
 * enabled. Any tab's sign-in refreshes it, since the catalog is the
 * account's. Consumes the outcome an OAuth callback left on the URL (the
 * same-tab and signed-out flows): a completed connection triggers one
 * refresh, a failure is returned for the host to show, as is a failure the
 * sign-in tab reported for a sign-in this tab started, or one naming no
 * attempt while a sign-in here waits. Both are removed from the address bar
 * without navigating.
 */
/**
 * The failure a sign-in reported, read without taking part in the refresh:
 * for a notice rendered apart from the catalog {@link useMcpCatalogRefresh}
 * keeps fresh.
 */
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
    // Subscribed even while disabled: the failure a sign-in tab reports
    // reaches the shared store for every host on the page.
    const unsubscribe = subscribeMcpConnectionCompletions((completion) => {
      // An expired or replaced state without an attempt ID cannot speak for
      // the Marketplace version currently signing in.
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

/** Render-nothing host for {@link useMcpCatalogRefresh} so the shared picker can mount it through the seam. */
export function AccountMcpCatalogRefresh({
  enabled,
  onRefresh,
}: AccountMcpCatalogRefreshProps): JSX.Element {
  useMcpCatalogRefresh(enabled, onRefresh);
  return <></>;
}

/**
 * The web app's {@link AccountMcpSeam}. Memoized on its callback so the
 * memoized picker keeps a stable prop identity across parent renders.
 */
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

/**
 * Whether a start on this server needs the user to sign in. A stored
 * connection's auth mode is what the broker found when it probed the server,
 * so it outranks the catalog, which decides only before there is one.
 */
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

/** One account MCP server the start flow can act on. */
export interface AccountMcpConnectionTarget {
  /** Stable row identity for the per-target start state. */
  readonly key: string;
  /** Ignored when {@link customUrl} is set. */
  readonly serverKey: string;
  readonly configId: string;
  readonly connectionState: RemoteControlMcpConnectionMetadata['connectionState'];
  readonly connectionRequiresAuth?: boolean;
  readonly authMode?: RemoteControlMcpConnectionMetadata['authMode'];
  /** Starts a new CUSTOM connection to this upstream instead of `serverKey`. */
  readonly customUrl?: string;
  /** Name for a new CUSTOM connection. */
  readonly displayName?: string;
  /** The name of an account the person adds beside another (CAN-6226). */
  readonly label?: string;
  /** Serialize Add submissions for this connector until the current POST settles. */
  readonly addAccount?: true;
  /**
   * The "All projects" choice this start carries (CAN-8552). A start without
   * it ends any other choice waiting on the same account.
   */
  readonly placementAttemptId?: string;
  /** Extra upstream headers stored with a new CUSTOM connection. */
  readonly headers?: Readonly<Record<string, string>>;
  /**
   * The catalog's endpoint choices for a curated server, when the host has
   * them. The row asks for one when {@link endpointChoiceRequired} is set or
   * the broker answers `endpoint_required`, and the start sends it as
   * `endpointUrl` (REG-3034).
   */
  readonly endpointOptions?: readonly CuratedMcpUrlOption[];
  /**
   * The server has more than one endpoint and no connection endpoint the
   * broker keeps, so the start must name one before it can run.
   */
  readonly endpointChoiceRequired?: boolean;
}

/** Credentials a host collected up front for one start attempt. */
export interface AccountMcpStartCredentials {
  readonly bearerToken?: string;
  readonly oauthClient?: {
    readonly clientId: string;
    readonly clientSecret?: string;
  };
  /**
   * One of the target's endpoint options, sent even when the broker would
   * keep the stored endpoint: the user chose a different one.
   */
  readonly endpointUrl?: string;
}

export type AccountMcpStartOutcome =
  | {
      readonly kind: 'connected';
      /** The connection made, when the broker named it. */
      readonly server?: {
        readonly serverKey: string;
        readonly configId: string;
      };
    }
  | { readonly kind: 'authorizing'; readonly authorizationUrl: string }
  | { readonly kind: 'token_required' }
  /** The server registers no clients; the row now asks for the user's app. */
  | {
      readonly kind: 'client_required';
      readonly clientSetup: AccountMcpClientSetup;
    }
  | {
      readonly kind: 'failed';
      readonly code: string | null;
      readonly recoveringAdd?: true;
      /** The header the broker refused, when it named one. */
      readonly header?: string;
    };

export interface AccountMcpConnectionRowState {
  /** Correlates callback failures with this target, including after it ends. */
  readonly attemptId: string | null;
  readonly busy: boolean;
  /** The failure's plain sentence; {@link errorCode} keeps the broker code. */
  readonly error: string | null;
  readonly errorCode: string | null;
  readonly authorizationUrl: string | null;
  /** Authorization was handed to a new tab and has not come back yet. */
  readonly pending: boolean;
  readonly needsToken: boolean;
  readonly bearerToken: string;
  /**
   * What the broker said the user's own OAuth app needs, once a start was
   * refused with `client_credentials_required`.
   */
  readonly clientSetup: AccountMcpClientSetup | null;
  /** The row collects an OAuth client ID (and maybe a secret) to connect. */
  readonly needsClient: boolean;
  readonly oauthClientId: string;
  readonly oauthClientSecret: string;
  /** The row asks which of {@link endpointOptions} to connect to. */
  readonly needsEndpoint: boolean;
  /** The target's endpoint choices; empty when it has none. */
  readonly endpointOptions: readonly CuratedMcpUrlOption[];
  /** The chosen endpoint's URL, or empty until one is chosen. */
  readonly endpointUrl: string;
  /** Whether a start attempt is allowed right now. */
  readonly canStart: boolean;
}

/**
 * Where a sign-in whose popup was blocked returns to in this tab, and how to
 * forget it when the start never leaves the page.
 */
export interface AccountMcpBlockedPopupReturn {
  /** Same-origin path the callback returns to, e.g. `/chat?draft=<id>`. */
  readonly returnTo: string;
  readonly discard: () => void;
}

/**
 * The host's answer when the browser blocks the sign-in popup: continue in
 * this tab and return to the given target, or `'stay'` to keep the tab
 * because leaving would lose something (staged attachments). When the tab
 * stays, the row waits with its Reopen link, which opens sign-in from a fresh
 * click.
 */
export type AccountMcpBlockedPopupPlan = AccountMcpBlockedPopupReturn | 'stay';

const NO_START_REQUESTS: ReadonlySet<string> = new Set();
const noStartRequestsSnapshot = (): ReadonlySet<string> => NO_START_REQUESTS;
const NO_ATTEMPTS: ReturnType<AccountMcpStartRequests['getAttempts']> =
  new Map();
const noAttemptsSnapshot = (): typeof NO_ATTEMPTS => NO_ATTEMPTS;

export interface AccountMcpConnectionStartOptions {
  /**
   * Keep row state in the page-wide store every shared host reads, so a
   * start from one surface (the Plugins picker on add) shows its pending
   * authorization, token or OAuth app prompt on another (the New Task strip,
   * the Activity rail). The store empties once no shared host is mounted
   * after a commit, so a hand-off between surfaces keeps it.
   */
  readonly shared?: boolean;
  /** Observe only this host's attempt; used by the saved-prompt setup tile. */
  readonly onAttemptStarted?: (
    key: string,
    attemptId: string | undefined,
  ) => void;
  /** Opt into popup-close and bounded waiting for the setup tile. */
  readonly watchAuthorization?: boolean;
  /** Detach the detail view on unmount and let an open sign-in tab finish. */
  readonly cancelOnUnmount?: boolean;
  /** Keep in-flight Marketplace starts owned when the attached panel changes. */
  readonly startRequests?: AccountMcpStartRequests;
  readonly onAuthorizationEnded?: (
    key: string,
    attemptId: string | undefined,
  ) => void;
  /**
   * Called when the browser blocks the sign-in popup: the host saves what
   * the navigation would lose and names where sign-in returns, or keeps the
   * tab with `'stay'`. Without it, or for null, sign-in returns to the
   * current location.
   */
  readonly blockedPopupReturn?: () => AccountMcpBlockedPopupPlan | null;
  /** Same-tab navigation to the authorization page; `location.assign` by default. */
  readonly navigate?: (url: string) => void;
}

/** Draft OAuth app fields for one row. */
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
  /** Chooses the endpoint the row's next start sends. */
  readonly setEndpoint: (key: string, url: string) => void;
  readonly cancelAuthorization: (key: string) => void;
  /**
   * Stop waiting on the row's start, for a host that closed the surface it
   * started from: a late reply never navigates, and a sign-in page already
   * handed to its tab stays open.
   */
  readonly detach: (key: string) => void;
  /**
   * Stop waiting on the sign-in `attemptId` started, whose tab reported a
   * failure (REG-3030); a row waiting on another sign-in keeps waiting.
   */
  readonly endAttempt: (attemptId: string) => void;
  /**
   * Drop the row's attempt state (error, token draft, pending authorization)
   * because the host is about to change the connection underneath it, e.g.
   * a disconnect. An in-flight start keeps its busy flag.
   */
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
  /** The sign-in attempt {@link authorizationUrl} belongs to (REG-3030). */
  readonly attemptId: string | null;
  /** The broker refused a start without an endpoint (`endpoint_required`). */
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

/** A start request the broker refused, with its code when the body had one. */
class StartFailure extends Error {
  constructor(
    readonly code: string | null,
    readonly header?: string,
    /** For `sign_in_unavailable`: whether a desktop can sign in instead. */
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
  // A disconnected bearer connection keeps its auth mode but loses its
  // token, so it needs the same token prompt as a re-authorization.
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

/** The chosen endpoint, once it is one of the target's options. */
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

/** The drafted OAuth app, once it has everything the server needs. */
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

// Page-wide row state for shared hosts (see
// `AccountMcpConnectionStartOptions.shared`).
const sharedRows = createMcpSignInRowStore<StartRowState>();

function noRowsSnapshot(): StartRows {
  return NO_ROWS;
}

function subscribeNothing(): () => void {
  return noop;
}

function noop(): void {}

/**
 * Rows after their targets' connection states changed: the connection
 * landed or was removed (from this surface or another reading the same
 * catalog), so every transient of the attempt (the pending authorization, a
 * token request and its draft, a stale error) described a connection that no
 * longer exists in that form. A connected row renders only its Disconnect; a
 * disconnected one starts over. A row that needs reconnecting keeps its
 * prompts but drops the pending authorization.
 */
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

/**
 * The account MCP connection start flow (`POST /api/cloud/mcp-connections`)
 * for one or more targets, keyed by {@link AccountMcpConnectionTarget.key}.
 * The Marketplace connection panel's action drives a single target; the cowork
 * Activity rail drives every listed server through the same state machine. A
 * refused start reports the broker's code on the row. Clearing a pending
 * authorization once the catalog reports the connection is part of the flow,
 * so hosts only have to re-render with fresh targets.
 */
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
  // `start` runs from event handlers after commit, so refs synced in an
  // effect always see the rows and options the user acted on.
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
  // A shared store is written by every host, so the change is applied after
  // commit rather than during this host's render. A target seen for the first
  // time is not a change: another host may already hold an attempt for it,
  // e.g. the New Task strip handing a sign-in to the chat's Activity rail.
  // One already connected is: the attempt it inherited has nothing left to
  // wait for.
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
  // The sign-ins these rows still wait on are this tab's pending ones: while
  // any waits, a failure that names no attempt is reported here (REG-3030).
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
      // This tab's id for a sign-in the start may hand to an authorization
      // page, so only this tab acts on how it ends (REG-3030). An access
      // token connects without one.
      // When this start began: an immediate connect counts for a Connect
      // only if it started after it.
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
      // Open synchronously with the user gesture: a browser allows one popup
      // per gesture, and none after the request below.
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
      // Blocked: never a second `window.open`, which would be blocked too.
      // Sign-in continues in this tab, returning where the host says, unless
      // the host keeps the tab.
      const blockedPlan =
        wantsTab && tab === null
          ? (startOptions.blockedPopupReturn?.() ?? null)
          : null;
      const stay = blockedPlan === 'stay';
      const blockedReturn = stay ? null : blockedPlan;
      let navigating = false;
      // Connected without a sign-in page: busy until the catalog shows it.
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
            // A secret the account can't store leaves an access token as the
            // only way in; otherwise the row collects the user's own app.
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
            // No dead end: the row asks which endpoint to use, and Connect
            // retries with it once one is chosen.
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
          // Marketplace starts wait on the accepted authorization, using the
          // same popup monitor and the broker's ten-minute flow window.
          if (
            startOptions.startRequests &&
            !startOptions.watchAuthorization &&
            !navigating
          )
            watchAuthorization(MCP_OAUTH_FLOW_TTL_MS);
          // A start that expected no sign-in page, or whose host keeps the
          // tab, stays pending with its Reopen link, which the user opens
          // themselves.
        } else {
          tab?.close();
          connectedNow = true;
          const serverKey = result.connection?.serverKey;
          const configId = result.connection?.configId;
          if (typeof serverKey === 'string' && typeof configId === 'string')
            outcome = { kind: 'connected', server: { serverKey, configId } };
          // Connected with no sign-in page: this tab's own sign-in, of the
          // account the broker named or the one it was started for.
          noteOwnMcpConnected(
            typeof serverKey === 'string' ? serverKey : target.serverKey,
            typeof configId === 'string' ? configId : target.configId,
            startedAt,
          );
          // No completion page will say so: tell the cue readers now.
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
          // The account can't sign in to this server: no OAuth app or token
          // prompt an earlier attempt showed would help.
          ...(code === ACCOUNT_MCP_SIGN_IN_UNAVAILABLE
            ? { clientSetup: null, requiresToken: false }
            : {}),
        });
        return header === undefined
          ? { kind: 'failed', code }
          : { kind: 'failed', code, header };
      } finally {
        if (!navigating) blockedReturn?.discard();
        // A connection made without a sign-in page stays busy until the
        // refreshed catalog shows it, so no surface reads it as not
        // connected in between.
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
      } catch {
        // Catalog refresh failure must not interrupt a successful connection start.
      }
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
  // Stops waiting on a start nobody is looking at any more: a late reply
  // neither navigates nor opens its sign-in page, while a page already handed
  // to its tab stays open for the person to finish.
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
          // A replay can be refused while the original exchange still runs.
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

/**
 * The start target for a catalog entry that carries account connection
 * metadata, or null for any other entry.
 */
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

/** Fallback subject when a host has no server name for the explanation. */
const UNNAMED_SERVER = 'This server';

interface AccountMcpClientFieldsProps {
  readonly serverName?: string;
  readonly row: AccountMcpConnectionRowState;
  readonly onChange: (draft: AccountMcpOAuthClientDraft) => void;
  /** The Activity rail's smaller rows. */
  readonly compact?: boolean;
}

/**
 * The user's own OAuth app for a server that registers no clients itself:
 * why, the redirect URI to register, and the client ID and (when the account
 * can store one) secret fields. Connect retries with them.
 */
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

/**
 * Which of a curated server's endpoints to connect to (REG-3034), as a radio
 * group: each option's label names it and its description, when the catalog
 * has one, describes it. Nothing is chosen up front, since the broker never
 * picks for a user who has to, so Connect waits for a choice.
 */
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
  /** The start flow the host owns, so it can read the row's state too. */
  readonly connection: AccountMcpConnectionStart;
  readonly target: AccountMcpConnectionTarget;
}

/** Whether a start can act on the target from the web at all. */
function canStartOnWeb(target: AccountMcpConnectionTarget): boolean {
  return (
    target.connectionState !== 'connected' &&
    target.connectionState !== 'desktop_only'
  );
}

interface AccountMcpConnectionFieldsProps extends AccountMcpConnectionControlProps {
  /** Shown above the token field while the start asks for a token. */
  readonly tokenHint?: ReactNode;
  /** Names the server in the OAuth app explanation. */
  readonly serverName?: string;
}

/**
 * What the next start still needs from the user (the OAuth app, the
 * endpoint, an access token) and the last start's failure. Nothing when
 * there is nothing to ask or report.
 */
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

/**
 * The start's actions for a dialog footer: **Sign in** (**Reconnect**,
 * **Enable**), or, while sign-in waits in another tab, **Cancel** and
 * **Reopen sign-in**. With a server name the actions name the service
 * (**Connect Granola**, **Reconnect Granola**).
 */
export function AccountMcpConnectionButtons({
  connection,
  target,
  serverName,
  size = 'md',
  renderPrimaryAction,
}: AccountMcpConnectionControlProps & {
  readonly serverName?: string;
  /** `control` matches the 28px detail action bar beside Share. */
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
  // A desktop's own server: its tools are chosen and enforced on that
  // desktop, and the cloud can't list them (CAN-6176).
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
