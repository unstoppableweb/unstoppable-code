import { waitForAccountProxyCapacity } from './quota-wait';
// Routes a Claude or Codex session through the connected account proxy
// (CAN-4020). The session's harness talks to an opaque loopback broker route;
// the broker sends this device's client key upstream, adds the session ids
// the proxy keys its account affinity on, and reports which account served
// each response. The harness child never sees the client key.

import { createHash } from 'node:crypto';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { resolveGatewayModelEntry } from '@canopy/execution-engine/lib/gateway-model-availability';
import { isOllamaModel } from '@canopy/desktop-shared/types';
import type { CodexConfig } from '@canopy/execution-engine/lib/codex-model-config';
import { getCodexGatewayProxyService } from '@canopy/core-runtime/node/agent/providers/codex';
import {
  CLAUDE_BROKER_ALLOWED_PATHS,
  CLAUDE_BROKER_ALLOWED_QUERIES,
  CLAUDE_BROKER_FORWARD_HEADERS,
  CODEX_BROKER_ALLOWED_PATHS,
  LOOPBACK_BROKER_AUTH_TOKEN,
} from '@canopy/desktop-shared/node/agent/gateway-broker-routes';
import { isProviderNativelyAuthenticatedForRouting } from '../auth/provider-auth-state';
import { getModelGatewayRequirementForOwner } from '../lib/model-gateway-state';
import { recordAccountProxyResponse } from './attribution';
import { chatPins } from './chat-pins-lazy';
import type { GatewayPreparedRequest } from '@canopy/core-runtime/node/model-broker/gateway-proxy';
import { ACCOUNT_PROXY_CODEX_PROVIDER_ID } from './codex-provider';
import { ACCOUNT_PROXY_OPEN_SERVER_TOKEN } from './client-key';
import { getAccountProxyPreferenceCommitRevision } from './preference-commits';
import {
  accountProxyClientKeyVersion,
  accountProxyConnectionRouting,
  getAccountProxyConnectionEpoch,
  getAccountProxyRouteTarget,
  loadAccountProxyClientKey,
  refreshAccountProxyRouteForPreflight,
  revealAccountProxyClientKey,
  reportAccountProxyClientKeyRejected,
  type AccountProxyHarness,
  type AccountProxyRouteTarget,
  accountProxyServingSignal,
  findAccountProxyAccount,
  isAccountProxyConnectionServing,
  isAccountProxyKeyEpochCurrent,
} from './service';

/** The request that runs a turn, per harness. */
const TURN_PATHS: Readonly<Record<AccountProxyHarness, string>> = {
  claude: '/v1/messages',
  codex: '/responses',
};

/**
 * A stable id for a session that does not reveal it: local session keys can
 * contain project and worktree names, and the proxy is a third party.
 */
function opaqueSessionId(sessionKey: string): string {
  return `canopy-${createHash('sha256').update(sessionKey).digest('hex').slice(0, 32)}`;
}

export interface AccountProxySessionRoute {
  /** Claude: proxy env for the SDK child. Codex: empty. */
  readonly env: Readonly<Record<string, string>>;
  /**
   * Who serves the work, stable across resolutions: each one registers a new
   * loopback route, but the proxy connection stays the same until the user
   * connects elsewhere. Continuations compare it.
   */
  readonly accountKey: string;
  /** Codex only: the thread-scoped provider block. The model stays native. */
  readonly codexConfig?: CodexConfig;
}

export interface ResolveAccountProxySessionRouteOptions {
  /** A quota continuation must never fall back to another billing route. */
  readonly requiredConnectionId?: string;
  readonly signal?: AbortSignal;
  /** Agent steps persist their quota pause instead of keeping a request open. */
  readonly checkpointQuota?: boolean;
  readonly harness: AccountProxyHarness;
  readonly model: string | undefined;
  /** The broker route owner, also the attribution key. */
  readonly sessionId: string;
  /** The parent chat's session, for a subagent run in its own process. */
  readonly parentSessionId?: string;
  /** Resolved only when the proxy could take the session. */
  readonly resolveWorkOwner: () => Promise<WorkOwner | undefined>;
}

type AccountProxyRouteCheck = Pick<
  ResolveAccountProxySessionRouteOptions,
  'harness' | 'model' | 'resolveWorkOwner' | 'requiredConnectionId'
> &
  Partial<
    Pick<
      ResolveAccountProxySessionRouteOptions,
      'sessionId' | 'parentSessionId'
    >
  >;

function routeDisabledResponse(
  harness: ResolveAccountProxySessionRouteOptions['harness'],
): Extract<GatewayPreparedRequest, { kind: 'respond' }> {
  const message =
    'Account proxy routing changed before this request was sent. Retry to use the updated routing settings.';
  return {
    kind: 'respond',
    status: 503,
    body: JSON.stringify(
      harness === 'claude'
        ? { type: 'error', error: { type: 'api_error', message } }
        : {
            error: {
              type: 'server_error',
              code: 'account_proxy_route_disabled',
              message,
            },
          },
    ),
  };
}

function pinCheckFailed(
  harness: ResolveAccountProxySessionRouteOptions['harness'],
): GatewayPreparedRequest {
  const message =
    "Couldn't check this chat's account pin, so nothing was sent. Restart the app; if it keeps failing, reinstall it.";
  return {
    kind: 'respond',
    status: 503,
    body: JSON.stringify(
      harness === 'claude'
        ? { type: 'error', error: { type: 'api_error', message } }
        : {
            error: {
              type: 'server_error',
              code: 'account_pin_unavailable',
              message,
            },
          },
    ),
  };
}

/**
 * A chat on its Claude login whose Claude is confirmed signed out fails
 * with what to do, instead of spending AI Credits or another account.
 */
async function refuseSignedOutNativeSignIn(
  options: AccountProxyRouteCheck,
): Promise<void> {
  if (
    await isProviderNativelyAuthenticatedForRouting(
      'claude',
      'account-proxy-native-sign-in',
    )
  )
    return;
  const gateway = await getModelGatewayRequirementForOwner(
    await options.resolveWorkOwner(),
    'resolveAccountProxySessionRoute',
  );
  if (gateway.kind !== 'unrestricted') return;
  throw new Error(
    "This chat uses your Claude login, and Claude isn't logged in on this computer. Nothing was sent to another account or billing route. Log in to Claude, or choose Automatic or a proxy account from the usage indicator below the message box.",
  );
}

/**
 * The proxy this session would go to, or null when it should use its usual
 * billing: the proxy is not set up for this harness, the model runs locally on Ollama or exists only on AI
 * Credits, or an organization requires its own gateway.
 */
async function checkAccountProxySessionRoute(
  options: AccountProxyRouteCheck,
  requireKnownAbsence = false,
  allowRepair = true,
): Promise<AccountProxyRouteTarget | null> {
  // Local models stay on this device.
  if (isOllamaModel(options.model)) return null;
  if (resolveGatewayModelEntry(options.model)?.gatewayOnly === true) {
    return null;
  }
  // A proxy that cannot be checked is treated like one that cannot be
  // reached: the work uses its usual billing instead of failing.
  const target = await getAccountProxyRouteTarget(options.harness, {
    allowRepair,
  }).catch((error: unknown) => {
    if (requireKnownAbsence) throw error;
    return null;
  });
  // A pinned chat (CAN-10365) fails instead of moving off the proxy. Pins
  // are read only while the proxy routes the harness, so a device that
  // doesn't use it never loads them.
  const routed =
    options.sessionId !== undefined &&
    (await accountProxyConnectionRouting(options.harness)) !== null;
  // A chat that chose the device's own Claude login (CAN-10320) doesn't
  // use the proxy, while other chats keep it. It never moves to AI Credits
  // either: a confirmed sign-out refuses its work, unless its organization
  // requires a gateway, which then serves it as it serves every chat.
  if (
    routed &&
    options.sessionId &&
    (await chatPins().usesNativeClaudeSignIn(
      options.sessionId,
      options.harness,
      options.parentSessionId,
    ))
  ) {
    // A reply paused on a proxy account's limit must continue there; it
    // never moves to the Claude login the chat chose since.
    if (options.requiredConnectionId)
      throw new Error(
        'This chat now uses your Claude login, so its paused reply on the account proxy was not continued. Nothing was sent. Send the message again to continue on your Claude login, or choose a proxy account from the usage indicator below the message box.',
      );
    await refuseSignedOutNativeSignIn(options);
    return null;
  }
  if (routed && options.sessionId)
    await chatPins().refuseUnservedPin(
      { ...options, sessionId: options.sessionId },
      target?.connection.id ?? null,
      async () =>
        (
          await getModelGatewayRequirementForOwner(
            await options.resolveWorkOwner(),
            'resolveAccountProxySessionRoute',
          )
        ).kind === 'unrestricted',
    );
  if (!target) return null;
  const gateway = await getModelGatewayRequirementForOwner(
    await options.resolveWorkOwner(),
    'resolveAccountProxySessionRoute',
  );
  return gateway.kind === 'unrestricted' ? target : null;
}

/**
 * Whether the proxy would take a session, without registering a route. The
 * session manager decides this once when it creates a session, so the
 * registry and the session agree on how the session is billed.
 */
export async function previewAccountProxySessionRoute(
  options: AccountProxyRouteCheck,
  requireKnownAbsence = false,
  readOptions?: { readonly allowRepair?: boolean },
): Promise<boolean> {
  const target = await checkAccountProxySessionRoute(
    options,
    requireKnownAbsence,
    readOptions?.allowRepair !== false,
  );
  return (
    target !== null &&
    (!options.requiredConnectionId ||
      target.connection.id === options.requiredConnectionId)
  );
}

/** How a read-only preflight sees the proxy's route for one harness. */
export type AccountProxyPreflightRoute = 'not-routed' | 'ready' | 'unconfirmed';

/**
 * For a read-only preflight about to choose a default billing lane
 * (one-window creates, CAN-7907): refreshes a stale route snapshot, then reads
 * the proxy's route for this harness once, so lane selection and the AI
 * Credits guard judge the same snapshot. `ready` means the proxy can take a
 * session now. `unconfirmed` means it routes this harness but can't be
 * confirmed, so a lane chosen without it could silently skip a working proxy.
 * A proxy with no usable account for this harness is `not-routed`: a session
 * there would fail, so another lane is right.
 */
export async function readAccountProxySessionRouteForPreflight(
  options: Pick<AccountProxyRouteCheck, 'harness' | 'resolveWorkOwner'>,
): Promise<AccountProxyPreflightRoute> {
  // A settings read that fails can't rule the proxy out.
  const routed = await refreshAccountProxyRouteForPreflight(
    options.harness,
  ).catch(() => true);
  if (!routed) return 'not-routed';
  // An organization that requires its own gateway never uses the proxy.
  const gateway = await getModelGatewayRequirementForOwner(
    await options.resolveWorkOwner(),
    'resolveAccountProxySessionRoute',
  );
  if (gateway.kind !== 'unrestricted') return 'not-routed';
  const target = await getAccountProxyRouteTarget(options.harness, {
    allowRepair: false,
  }).catch(() => null);
  if (!target) return 'unconfirmed';
  return target.noUsableAccounts === null ? 'ready' : 'not-routed';
}

/** The proxy route for one session, or null; see the check above. */
export async function resolveAccountProxySessionRoute(
  options: ResolveAccountProxySessionRouteOptions,
): Promise<AccountProxySessionRoute | null> {
  let registeredCommitRevision = getAccountProxyPreferenceCommitRevision();
  let target = await checkAccountProxySessionRoute(options);
  if (
    options.requiredConnectionId &&
    (!target || target.connection.id !== options.requiredConnectionId)
  ) {
    throw new Error(
      'The account proxy connection for this continuation is unavailable.',
    );
  }
  if (target?.noUsableAccounts) throw new Error(target.noUsableAccounts);
  if (target && target.readyAccounts === 0) {
    const waitingConnection = target.connection.id;
    await waitForAccountProxyCapacity(
      options.harness,
      waitingConnection,
      {},
      options.signal,
    );
    registeredCommitRevision = getAccountProxyPreferenceCommitRevision();
    target = await checkAccountProxySessionRoute(options);
    if (!target || target.connection.id !== waitingConnection)
      throw new Error(
        'The account proxy connection for this continuation is unavailable.',
      );
  }
  // If proxy routing or opt-in changed while checking the route, re-verify
  // before registering a broker route for a new session (CAN-9909).
  if (
    target &&
    getAccountProxyPreferenceCommitRevision() !== registeredCommitRevision
  ) {
    registeredCommitRevision = getAccountProxyPreferenceCommitRevision();
    target = await checkAccountProxySessionRoute(options);
    if (
      options.requiredConnectionId &&
      (!target || target.connection.id !== options.requiredConnectionId)
    ) {
      throw new Error(
        'The account proxy connection for this continuation is unavailable.',
      );
    }
    if (target?.noUsableAccounts) throw new Error(target.noUsableAccounts);
  }
  if (!target) return null;
  const connectionId = target.connection.id;
  let validatedCommitRevision = registeredCommitRevision;
  let firstRequestDispatched = false;
  const revalidateFirstRequestRoute = async (): Promise<boolean> => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const currentRevision = getAccountProxyPreferenceCommitRevision();
      if (currentRevision === validatedCommitRevision) return true;
      const currentTarget = await getAccountProxyRouteTarget(options.harness, {
        allowRepair: false,
      }).catch(() => null);
      // The route's session headers were built from the affinity setting at
      // registration; a changed setting refuses the route so it is rebuilt,
      // never sent with the old headers (CAN-9909).
      if (
        !currentTarget ||
        currentTarget.connection.id !== target.connection.id ||
        currentTarget.connection.url !== target.connection.url ||
        currentTarget.keepChatOnOneAccount !== target.keepChatOnOneAccount
      ) {
        return false;
      }
      if (getAccountProxyPreferenceCommitRevision() !== currentRevision) {
        continue;
      }
      validatedCommitRevision = currentRevision;
      return true;
    }
    return false;
  };
  const sessionHeaders: Record<string, string> = target.keepChatOnOneAccount
    ? {
        'x-session-id': opaqueSessionId(options.sessionId),
        ...(options.parentSessionId
          ? { 'x-parent-session-id': opaqueSessionId(options.parentSessionId) }
          : {}),
      }
    : {};
  const route = await getCodexGatewayProxyService().registerRoute({
    sessionId: options.sessionId,
    upstreamUrl:
      options.harness === 'claude'
        ? target.connection.url
        : `${target.connection.url}/v1`,
    allowedPaths:
      options.harness === 'claude'
        ? CLAUDE_BROKER_ALLOWED_PATHS
        : CODEX_BROKER_ALLOWED_PATHS,
    allowedQueries:
      options.harness === 'claude' ? CLAUDE_BROKER_ALLOWED_QUERIES : [],
    forwardHeaders: [
      ...(options.harness === 'claude' ? CLAUDE_BROKER_FORWARD_HEADERS : []),
    ],
    // The harness's own session headers stay behind. CLIProxyAPI takes the
    // first identity it recognizes: for Claude that is Claude Code's session
    // in the request body, which keeps a chat and its in-process subagents on
    // one account; a delegated Claude child is its own Claude session and
    // keeps its own account. For Codex, Codex's headers would outrank
    // Canopy's ids, so without them the chat id and X-Parent-Session-ID keep
    // delegated Codex children on their parent's account.
    forwardCanopyHeaders: false,
    extraHeaders: sessionHeaders,
    // The proxy is the user's own; large context windows send bodies past
    // the hosted routes' 8 MiB ceiling.
    unlimitedRequestBody: true,
    // Requests in flight, and their retries, stop when the proxy on this
    // device stops serving, before its released port can be taken.
    upstreamSignal: accountProxyServingSignal,
    // Re-read per request so a replaced key applies to running sessions.
    resolveToken: async () => {
      // A stopped proxy on this device gets no key, so the broker forwards
      // nothing to the port it released.
      if (!isAccountProxyConnectionServing(target.connection)) return null;
      // Before the route dispatches its first request, re-check if a proxy
      // opt-in, routing or connection commit landed after registration.
      if (!firstRequestDispatched) {
        if (!(await revalidateFirstRequestRoute())) return null;
      }
      const keyConnectionEpoch = getAccountProxyConnectionEpoch();
      const clientKey = await loadAccountProxyClientKey(target.connection);
      if (!isAccountProxyConnectionServing(target.connection)) return null;
      // Re-check after awaiting the credential store so a disable, opt-out or
      // same-server reconnect rotating credentials during key load cannot send
      // the first request with a retired bearer (CAN-9909).
      if (!firstRequestDispatched) {
        if (
          !isAccountProxyKeyEpochCurrent(keyConnectionEpoch) ||
          !(await revalidateFirstRequestRoute())
        ) {
          return null;
        }
      }
      if (clientKey === undefined) return null;
      // The epoch this key loaded under travels with this request's
      // credential; `beforeDispatch` compares it per request, so another
      // request that loaded a newer key cannot vouch for this one (CAN-9909).
      if (clientKey === null) {
        return {
          token: ACCOUNT_PROXY_OPEN_SERVER_TOKEN,
          dispatchTag: keyConnectionEpoch,
        };
      }
      // Revealed last: a launch that ended meanwhile sends nothing.
      const token = revealAccountProxyClientKey(clientKey);
      if (token === null) return null;
      return {
        token,
        credentialVersion: accountProxyClientKeyVersion(clientKey),
        dispatchTag: keyConnectionEpoch,
      };
    },
    ...(options.checkpointQuota
      ? {}
      : {
          waitForQuotaRecovery: (signal: AbortSignal): Promise<void> =>
            waitForAccountProxyCapacity(
              options.harness,
              connectionId,
              {},
              signal,
            ),
        }),
    prepareRequest: async (request) => {
      let prepared: GatewayPreparedRequest;
      try {
        prepared = await chatPins().prepareChatPinRequest(
          options,
          connectionId,
          request,
          TURN_PATHS[options.harness],
        );
      } catch {
        // The pins code itself couldn't run, so whether this chat is pinned
        // is unknown: nothing is sent.
        return pinCheckFailed(options.harness);
      }
      if (prepared.kind !== 'forward') return prepared;
      // Re-validate before returning from request preparation (after body
      // upload and pin preparation). `firstRequestDispatched` is NOT flipped
      // here; it flips synchronously in `beforeDispatch` in the exact tick
      // right before `fetch` sends upstream (CAN-9909).
      if (!firstRequestDispatched) {
        if (
          !isAccountProxyConnectionServing(target.connection) ||
          !(await revalidateFirstRequestRoute()) ||
          !isAccountProxyConnectionServing(target.connection) ||
          getAccountProxyPreferenceCommitRevision() !== validatedCommitRevision
        ) {
          return routeDisabledResponse(options.harness);
        }
      }
      return prepared;
    },
    beforeDispatch: (keyConnectionEpoch) => {
      // Every request, not only the first: a credential loaded before a
      // reconnect, opt-out or replacement advanced the epoch is retired, even
      // when a sibling request with a newer key already dispatched (CAN-9909).
      if (
        typeof keyConnectionEpoch !== 'number' ||
        !isAccountProxyKeyEpochCurrent(keyConnectionEpoch)
      ) {
        return routeDisabledResponse(options.harness);
      }
      if (firstRequestDispatched) return null;
      if (
        !isAccountProxyConnectionServing(target.connection) ||
        getAccountProxyPreferenceCommitRevision() !== validatedCommitRevision
      ) {
        return routeDisabledResponse(options.harness);
      }
      firstRequestDispatched = true;
      return null;
    },
    // A refused client key is checked and replaced before the next session
    // routes, so later sessions do not keep sending a revoked key.
    onCredentialRejected: (_status, credentialVersion) => {
      if (credentialVersion)
        reportAccountProxyClientKeyRejected(credentialVersion);
    },
    onUpstreamResponse: ({ status, path, headers }) => {
      chatPins().noteAccountProxyResponse(
        connectionId,
        status,
        headers.get('x-cpa-trace-id'),
      );
      recordAccountProxyResponse({
        sessionId: options.sessionId,
        connectionId,
        traceHeader: headers.get('x-cpa-trace-id'),
        lookupAccount: findAccountProxyAccount,
        // Only a turn that succeeded shows where the chat runs now. Claude
        // Code's token counts carry no session in the body, so the proxy can
        // answer them from another account, and a failed attempt may be
        // retried elsewhere; either would show a move that did not happen.
        movesChat:
          status >= 200 && status < 300 && path === TURN_PATHS[options.harness],
      });
    },
  });
  if (options.harness === 'claude') {
    return {
      accountKey: `account-proxy:${connectionId}`,
      env: {
        ANTHROPIC_BASE_URL: route.baseUrl,
        ANTHROPIC_AUTH_TOKEN: LOOPBACK_BROKER_AUTH_TOKEN,
        ANTHROPIC_API_KEY: '',
        // Either flag sends Claude Code to a cloud provider and skips the base
        // URL, so the chat would bill there while labelled as the proxy's.
        CLAUDE_CODE_USE_BEDROCK: '',
        CLAUDE_CODE_USE_VERTEX: '',
      },
    };
  }
  return {
    accountKey: `account-proxy:${connectionId}`,
    env: {},
    codexConfig: {
      model_provider: ACCOUNT_PROXY_CODEX_PROVIDER_ID,
      model_providers: {
        [ACCOUNT_PROXY_CODEX_PROVIDER_ID]: {
          name: 'Account proxy',
          base_url: route.baseUrl,
          wire_api: 'responses',
          requires_openai_auth: false,
        },
      },
    },
  };
}
