import { waitForAccountProxyCapacity } from './quota-wait';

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

const TURN_PATHS: Readonly<Record<AccountProxyHarness, string>> = {
  claude: '/v1/messages',
  codex: '/responses',
};

function opaqueSessionId(sessionKey: string): string {
  return `canopy-${createHash('sha256').update(sessionKey).digest('hex').slice(0, 32)}`;
}

export interface AccountProxySessionRoute {
  readonly env: Readonly<Record<string, string>>;
  readonly accountKey: string;
  readonly codexConfig?: CodexConfig;
}

export interface ResolveAccountProxySessionRouteOptions {
  readonly requiredConnectionId?: string;
  readonly signal?: AbortSignal;
  readonly checkpointQuota?: boolean;
  readonly harness: AccountProxyHarness;
  readonly model: string | undefined;
  readonly sessionId: string;
  readonly parentSessionId?: string;
  readonly chatSessionId?: string;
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

async function checkAccountProxySessionRoute(
  options: AccountProxyRouteCheck,
  requireKnownAbsence = false,
  allowRepair = true,
): Promise<AccountProxyRouteTarget | null> {
  if (isOllamaModel(options.model)) return null;
  if (resolveGatewayModelEntry(options.model)?.gatewayOnly === true) {
    return null;
  }
  const target = await getAccountProxyRouteTarget(options.harness, {
    allowRepair,
  }).catch((error: unknown) => {
    if (requireKnownAbsence) throw error;
    return null;
  });
  const routed =
    options.sessionId !== undefined &&
    (await accountProxyConnectionRouting(options.harness)) !== null;
  if (
    routed &&
    options.sessionId &&
    (await chatPins().usesNativeClaudeSignIn(
      options.sessionId,
      options.harness,
      options.parentSessionId,
    ))
  ) {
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

export type AccountProxyPreflightRoute = 'not-routed' | 'ready' | 'unconfirmed';

export async function readAccountProxySessionRouteForPreflight(
  options: Pick<AccountProxyRouteCheck, 'harness' | 'resolveWorkOwner'>,
): Promise<AccountProxyPreflightRoute> {
  const routed = await refreshAccountProxyRouteForPreflight(
    options.harness,
  ).catch(() => true);
  if (!routed) return 'not-routed';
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
  const ownSessionId = options.chatSessionId ?? options.sessionId;
  const sessionHeaders: Record<string, string> = target.keepChatOnOneAccount
    ? {
        'x-session-id': opaqueSessionId(ownSessionId),
        ...(options.parentSessionId && options.parentSessionId !== ownSessionId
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
    forwardCanopyHeaders: false,
    extraHeaders: sessionHeaders,
    unlimitedRequestBody: true,
    upstreamSignal: accountProxyServingSignal,
    resolveToken: async () => {
      if (!isAccountProxyConnectionServing(target.connection)) return null;
      if (!firstRequestDispatched) {
        if (!(await revalidateFirstRequestRoute())) return null;
      }
      const keyConnectionEpoch = getAccountProxyConnectionEpoch();
      const clientKey = await loadAccountProxyClientKey(target.connection);
      if (!isAccountProxyConnectionServing(target.connection)) return null;
      if (!firstRequestDispatched) {
        if (
          !isAccountProxyKeyEpochCurrent(keyConnectionEpoch) ||
          !(await revalidateFirstRequestRoute())
        ) {
          return null;
        }
      }
      if (clientKey === undefined) return null;
      if (clientKey === null) {
        return {
          token: ACCOUNT_PROXY_OPEN_SERVER_TOKEN,
          dispatchTag: keyConnectionEpoch,
        };
      }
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
        return pinCheckFailed(options.harness);
      }
      if (prepared.kind !== 'forward') return prepared;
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
        sessionId: ownSessionId,
        daemonTurn: options.chatSessionId !== undefined,
        connectionId,
        traceHeader: headers.get('x-cpa-trace-id'),
        lookupAccount: findAccountProxyAccount,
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
