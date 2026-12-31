import { randomUUID } from 'node:crypto';
import {
  HelperPolicyBlockedError,
  HelperWorkerUnavailableError,
  type HelperPolicyPreflight,
  type HelperRouteLease,
  type HelperRouteRequest,
  type HelperQuotaWait,
} from '@canopy/core-runtime/node/agent/helpers';
import {
  LOOPBACK_BROKER_AUTH_TOKEN,
  LOOPBACK_BROKER_SECRET_HEADER,
  type DaemonModelBroker,
  type DaemonModelRouteBinding,
  type DaemonModelRouteOpen,
} from '@canopy/core-runtime/node/model-broker';
import type { BrokeredHelperParams } from '@canopy/protocol/canopy-core/worker/agent-brokered-helper';

type Funding = BrokeredHelperParams['funding'];
type Opened = Extract<DaemonModelRouteOpen, { kind: 'opened' }>;

// The trusted authority resolves the work owner, consent, policy, account,
// credential generation and exact runtime model. Gateway custody can bind its
// own openGatewayRoute and releaseHolder here without exporting key material.
type HelperAdmission = { readonly sdkModel: string } & (
  | {
      readonly funding: 'ai-credits';
      readonly binding: Omit<DaemonModelRouteBinding, 'executionId'>;
      readonly broker: Pick<
        DaemonModelBroker,
        'openAiCreditsRoute' | 'releaseExecution'
      >;
    }
  | {
      readonly funding: 'model-gateway' | 'account-proxy';
      readonly harness: 'claude' | 'codex';
      open(holderId: string): Promise<Opened | { readonly kind: 'refused' }>;
      releaseHolder(holderId: string): void;
      readonly waitForQuotaRecovery?: HelperQuotaWait;
    }
);

/**
 * Admission may serve a different runtime model (`sdkModel`) than the one
 * requested. The structured helper host checks the stored organization model
 * policy against the requested model; {@link openHelperBrokerRoute} checks it
 * again against the served model whenever the two differ.
 */
export interface HelperCredentialAuthority {
  admit(
    request: HelperRouteRequest,
    signal: AbortSignal,
  ): Promise<HelperAdmission | undefined>;
}

const providers = {
  'model-gateway': 'canopy_org_gateway',
  'account-proxy': 'canopy_account_proxy',
  'ai-credits': 'canopy_ai_credits',
} as const;

function childConfiguration(
  admission: HelperAdmission,
  harness: HelperRouteLease['harness'],
  child: Opened['child'],
): Pick<HelperRouteLease, 'envOverride' | 'codexConfig'> {
  const { baseUrl, authToken, routeSecret: secret } = child;
  // The upstream key and origin belong exclusively to the broker. Reject a
  // miswired adapter before constructing a provider environment.
  if (
    !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/codex-gateway\/[a-f0-9]{48}$/.test(
      baseUrl,
    ) ||
    !URL.canParse(baseUrl) ||
    authToken !== LOOPBACK_BROKER_AUTH_TOKEN ||
    !/^[a-f0-9]{64}$/.test(secret)
  )
    throw new HelperWorkerUnavailableError();
  if (harness === 'claude') {
    return {
      envOverride: {
        ANTHROPIC_BASE_URL: baseUrl,
        ANTHROPIC_AUTH_TOKEN: authToken,
        ANTHROPIC_API_KEY: '',
        ANTHROPIC_CUSTOM_HEADERS: `${LOOPBACK_BROKER_SECRET_HEADER}: ${secret}`,
        CLAUDE_CODE_INLINE_TOOLS: 'false',
        CLAUDE_CODE_USE_BEDROCK: '',
        CLAUDE_CODE_USE_VERTEX: '',
      },
    };
  }
  // The report-only runtime applies this block at thread/start, never in argv.
  const provider = providers[admission.funding];
  return {
    codexConfig: {
      model_provider: provider,
      model: admission.sdkModel,
      model_providers: {
        [provider]: {
          name: provider,
          base_url: baseUrl,
          wire_api: 'responses',
          requires_openai_auth: false,
          http_headers: { [LOOPBACK_BROKER_SECRET_HEADER]: secret },
        },
      },
    },
  };
}

export async function openHelperBrokerRoute(
  credentials: HelperCredentialAuthority,
  policy: HelperPolicyPreflight,
  expected: Funding,
  request: HelperRouteRequest,
  signal: AbortSignal,
): Promise<HelperRouteLease> {
  signal.throwIfAborted();
  const admission = await credentials.admit(request, signal);
  signal.throwIfAborted();
  if (!admission || admission.funding !== expected)
    throw new HelperWorkerUnavailableError();
  // The provider runs the admitted model, so the policy must allow it too.
  // Nothing is open yet, so a refusal here has nothing to release.
  if (
    admission.sdkModel !== request.model &&
    (await policy.isBlocked(
      {
        model: admission.sdkModel,
        ...(request.workspaceId !== undefined && {
          workspaceId: request.workspaceId,
        }),
        ...(request.workOwner !== undefined && {
          workOwner: request.workOwner,
        }),
      },
      signal,
    ))
  )
    throw new HelperPolicyBlockedError(
      'The organization model policy blocks this helper model.',
    );
  signal.throwIfAborted();

  // An execution id is daemon-minted per opening, independent of the wire
  // idempotency key. A late cancellation cannot release another run's route.
  const holderId = randomUUID();
  const credits = admission.funding === 'ai-credits';
  const harness = credits ? admission.binding.harness : admission.harness;
  const release = (): void => {
    if (credits) admission.broker.releaseExecution(holderId);
    else admission.releaseHolder(holderId);
  };
  try {
    const opened = credits
      ? await admission.broker.openAiCreditsRoute({
          ...admission.binding,
          executionId: holderId,
        })
      : await admission.open(holderId);
    signal.throwIfAborted();
    if (opened.kind !== 'opened') throw new HelperWorkerUnavailableError();
    const configuration = childConfiguration(admission, harness, opened.child);
    let held = true;
    const revoke = (): void => {
      if (!held) return;
      held = false;
      signal.removeEventListener('abort', revoke);
      release();
    };
    signal.addEventListener('abort', revoke, { once: true });
    return {
      harness,
      providerType: harness,
      source: expected,
      sdkModel: admission.sdkModel,
      aiCreditsRouted: expected !== 'account-proxy',
      modelGatewayRouted: expected === 'model-gateway',
      accountProxyRouted: expected === 'account-proxy',
      ...(admission.funding === 'account-proxy' &&
        admission.waitForQuotaRecovery && {
          waitForQuotaRecovery: admission.waitForQuotaRecovery,
        }),
      ...configuration,
      release: revoke,
    };
  } catch {
    release();
    throw new HelperWorkerUnavailableError();
  }
}
