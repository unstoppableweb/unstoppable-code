import {
  DEFAULT_AI_GATEWAY_INCLUDE,
  gatewayActive,
  ownerGateways,
} from '@/lib/model-gateway/gateways';
import { AI_CREDITS_PROXY_ERROR_MARKER } from '@canopy/protocol';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import type { ProviderKeyProvider } from '@canopy/protocol/canopy-core';
import {
  isCloudAiGatewayEnabled,
  isCloudProviderKeysEnabled,
} from '@/lib/feature-flags/ai-gateway';
import {
  markCloudGatewayKeyRejected,
  resolveCloudGatewayKey,
} from '@/lib/model-gateway/cloud-key';
import {
  resolveByogModelGatewayId,
  resolveByokModelGatewayId,
} from '@/lib/model-gateway/cloud-model-id';
import {
  markProviderKeyRejected,
  resolveProviderKey,
} from '@/lib/model-provider-keys/provider-key-service';
import {
  PROVIDER_KEY_KEY_NAMES,
  PROVIDER_KEY_PROVIDER_NAMES,
  PROVIDER_KEY_UPSTREAM,
} from '@/lib/model-provider-keys/provider-key-probe';
import {
  loadProviderKeyTwins,
  PROVIDER_KEY_HARNESS,
  providerModelListed,
} from '@/lib/cloud/cloud-provider-key-models';
import {
  personalGatewayConfig,
  personalGatewayKind,
  personalGatewayUseInCloudChats,
} from '@/lib/model-gateway/service';
import { isModelBlockedForUser } from '@/lib/model-policy/model-policy-service';
import {
  fetchPublicHttpsStream,
  PublicHttpsFetchError,
} from '@/lib/plugin-marketplaces/public-https-fetch';
import { MAX_PROXY_REQUEST_BODY_BYTES } from '@/lib/pipelines/pipeline-size-limits';
import type { PersonalAiGatewayConfig } from '@canopy/protocol/model-gateway';
import { ibmBobWebUserAgent } from '@/lib/model-gateway/ibm-bob-client';
import {
  gatewayInferenceAdapter,
  type AiGatewayKind,
} from '@canopy/protocol/model-gateway/presets';
import {
  adaptBobResponse,
  IBM_BOB_CHAT_COMPLETIONS_PATH,
  IBM_BOB_PERIMETER_MESSAGE,
  ibmBobRequestHeaders,
  prepareBobRequest,
  type BobPreparedRequest,
} from '@canopy/protocol/model-gateway/ibm-bob';
import type {
  VerifiedWorkOwner,
  WorkOwnerRefusal,
} from '@/lib/work-owner/verified-work-owner';
import type { BilledSource } from './billing-source';
import { guardRoutingFields } from './body-prefix';
import type { GatewayWireApi } from './cost-extractor';
import {
  readGatewayErrorIdentity,
  readGatewayErrorPayload,
  readGatewayRefusalMessage,
} from './gateway-rejection';
import { readBodyText, RequestBodyTooLargeError } from './strict-tool-schemas';
import { stringifyJson } from './responses-tool-schemas';

// Cloud chats on the owner's own AI gateway (CAN-5810). A `byog/` model from a
// Cowork session goes to the work owner's gateway with the member's saved key:
// no AI Credits are reserved, debited or recorded. Every failure is a typed,
// marked refusal, never a fallback to AI Credits.
//
// A `byok/` model goes the same way to Anthropic or OpenAI with the person's
// own API key, for a Personal work owner only.

const logger = loggerFor('llm-proxy-cloud-gateway');

const BYOG_MODEL_PREFIX = 'byog/';
const BYOK_MODEL_PREFIX = 'byok/';

// BYOG transport defaults; Credits has a separate 150-second headers budget.
const UPSTREAM_CONNECT_TIMEOUT_MS = 10_000;
const UPSTREAM_HEADERS_TIMEOUT_MS = 300_000;
const UPSTREAM_BODY_IDLE_TIMEOUT_MS = 300_000;

export type CloudGatewayErrorCode =
  | 'gateway_key_rejected'
  | 'gateway_refused'
  | 'gateway_unreachable'
  | 'gateway_model_not_offered'
  | 'gateway_key_missing'
  | 'gateway_required'
  | 'gateway_feature_off'
  | 'provider_key_rejected'
  | 'provider_refused'
  | 'provider_billing'
  | 'provider_model_unavailable'
  | 'provider_unreachable'
  | 'provider_key_missing'
  | 'provider_key_feature_off'
  | 'provider_key_owner_unsupported';

const CLOUD_GATEWAY_MESSAGES: Record<CloudGatewayErrorCode, string> = {
  gateway_key_rejected:
    'Your AI gateway rejected the API key. Save it again in AI gateway settings.',
  gateway_refused:
    'Your AI gateway refused the request. Check your AI gateway account and model access.',
  gateway_unreachable:
    'Unable to reach your AI gateway from the cloud. Cloud chats need a public HTTPS address.',
  gateway_model_not_offered: "This model isn't offered by your AI gateway.",
  gateway_key_missing:
    'Add your AI gateway key for cloud chats in AI gateway settings.',
  gateway_required: 'This account only allows models from its AI gateway.',
  gateway_feature_off: "AI gateway models aren't available in cloud chats.",
  provider_key_rejected:
    'Your provider rejected your API key. Save it again in Model providers settings.',
  provider_refused:
    'Your provider refused the request. Check your account and model access.',
  provider_billing:
    'Your provider account is out of credit or quota. Check its billing, then try again.',
  provider_model_unavailable:
    "This model isn't available on your API key. Pick another model.",
  provider_unreachable: 'Unable to reach your provider. Try again.',
  provider_key_missing:
    'Add your API key in Model providers settings to use this model.',
  provider_key_feature_off:
    "Models on your own API keys aren't available in cloud chats.",
  provider_key_owner_unsupported:
    'Models on your own API keys run only in your Personal account.',
};

/** The sentence for a provider-key refusal that names the provider. */
function providerKeySentence(
  code: CloudGatewayErrorCode,
  provider: ProviderKeyProvider,
  keyRejected = false,
): string | undefined {
  const name = PROVIDER_KEY_PROVIDER_NAMES[provider];
  const keyName = PROVIDER_KEY_KEY_NAMES[provider];
  switch (code) {
    case 'provider_key_rejected':
      return `${name} rejected your ${keyName}. Save it again in Model providers settings.`;
    case 'provider_refused':
      return `${name} refused the request. Check your ${name} account and model access.`;
    case 'provider_billing':
      return `Your ${name} account is out of credit or quota. Check its billing in ${name}, then try again.`;
    case 'provider_model_unavailable':
      return `This model isn't available on your ${keyName}. Pick another model.`;
    case 'provider_unreachable':
      return `Unable to reach ${name}. Try again.`;
    case 'provider_key_missing':
      // A stored key the provider refused is no usable key too; say so.
      return keyRejected
        ? `Your ${keyName} was rejected. Save it again in Model providers settings.`
        : `Add your ${keyName} in Model providers settings to use this model.`;
    default:
      return undefined;
  }
}

/**
 * The refusal in the proxy's marked envelope (`proxyFailureBody` in
 * `gateway-forward.ts`, same field order). Always 400: Claude Code and Codex
 * fail fast on it but retry 403 and 5xx for minutes. Claude Code keeps only
 * `message`, so it ends with a `[canopy:<code>]` token Core matches on.
 * `gatewayMessage` is the gateway's own sanitized text for `gateway_refused`.
 */
export function cloudGatewayErrorResponse(
  code: CloudGatewayErrorCode,
  correlationId: string,
  gatewayMessage?: string,
  provider?: ProviderKeyProvider,
  keyRejected = false,
): Response {
  const sentence =
    gatewayMessage !== undefined
      ? `Your AI gateway refused the request: ${gatewayMessage}`
      : ((provider === undefined
          ? undefined
          : providerKeySentence(code, provider, keyRejected)) ??
        CLOUD_GATEWAY_MESSAGES[code]);
  return Response.json(
    {
      error: {
        canopy_proxy: AI_CREDITS_PROXY_ERROR_MARKER,
        code,
        correlation_id: correlationId,
        message: `${sentence} [canopy:${code}]`,
        type: 'invalid_request_error',
      },
    },
    { status: 400 },
  );
}

export interface CloudGatewayTarget {
  userId: number;
  organizationId: string;
  coreSessionId: string | null;
  upstreamModel: string;
  stripCacheControl: boolean;
  apiKey: string;
  baseUrl: string;
  /** The preset a custom gateway URL belongs to, which picks the adapter. */
  gatewayKind: AiGatewayKind | null;
  keyRevision: string;
}

/** A `byok/` request: the person's own Anthropic or OpenAI key. */
export interface ProviderKeyTarget {
  userId: number;
  provider: ProviderKeyProvider;
  coreSessionId: string | null;
  /** The provider's own model id. */
  upstreamModel: string;
  apiKey: string;
  /** The provider's API origin. */
  baseUrl: string;
  /** Pass to `markProviderKeyRejected` so a newer key is never marked. */
  keyRevision: number;
}

export type CloudGatewayRoute =
  | { kind: 'credits' }
  | { kind: 'refused'; response: Response }
  | { kind: 'owner_refused'; refusal: WorkOwnerRefusal }
  | { kind: 'byog'; target: CloudGatewayTarget }
  | { kind: 'provider_key'; target: ProviderKeyTarget };

/** Where an own-model request goes: the owner's gateway or the provider. */
export type OwnModelUpstreamTarget =
  | ({ kind: 'gateway' } & CloudGatewayTarget)
  | ({ kind: 'provider_key' } & ProviderKeyTarget);

type OwnerGateway =
  | { refusal: WorkOwnerRefusal }
  | {
      organizationId: string;
      gateway: PersonalAiGatewayConfig;
      gatewayKind: AiGatewayKind | null;
    };

async function resolveSourceWorkOwner(source: BilledSource) {
  return source.resolveWorkOwner
    ? source.resolveWorkOwner()
    : (source.workOwner ?? { status: 'missing' as const });
}

type WorkOwnerResolution = Awaited<ReturnType<typeof resolveSourceWorkOwner>>;

/** The work owner's organization id and its validated gateway; null when unknown. */
async function readOwnerGateway(
  source: BilledSource,
  resolved?: WorkOwnerResolution,
): Promise<OwnerGateway | null> {
  const resolution = resolved ?? (await resolveSourceWorkOwner(source));
  if (resolution.status === 'refused') return { refusal: resolution };
  if (resolution.status !== 'verified') return null;
  const organizationId =
    resolution.owner.kind === 'organization'
      ? resolution.owner.externalId
      : source.user?.personalOrganizationExternalId;
  if (!organizationId) return null;
  const organization = await prisma.organization.findFirst({
    where: { externalId: organizationId, deletedAt: null },
    select: {
      config: {
        select: {
          modelGatewayBaseUrl: true,
          modelGatewayKind: true,
          modelGatewayModels: true,
          modelGatewayDisplayName: true,
          enforceMemberModelGateway: true,
          modelGatewayEnforced: true,
          modelGatewayPromptCachePassthrough: true,
          useModelGatewayInCloudChats: true,
          externalId: true,
          aiGateways: DEFAULT_AI_GATEWAY_INCLUDE,
        },
      },
    },
  });
  const config = organization?.config ?? null;
  const ownerKind =
    resolution.owner.kind === 'organization' ? 'organization' : 'personal';
  // Cloud chats route the default gateway only (CAN-10011), and only while it
  // is switched on: an organization's Offer to members alone isn't enough.
  const defaultGateway = ownerGateways(ownerKind, config)[0];
  if (
    defaultGateway !== undefined &&
    !gatewayActive(ownerKind, defaultGateway, true)
  )
    return null;
  // "Use on" is a Personal choice: an organization's gateway always applies.
  if (
    resolution.owner.kind !== 'organization' &&
    !personalGatewayUseInCloudChats(config)
  )
    return null;
  try {
    const gateway = personalGatewayConfig(organizationId, config);
    return gateway?.enabled && gateway.baseUrl
      ? { organizationId, gateway, gatewayKind: personalGatewayKind(config) }
      : null;
  } catch {
    // Invalid stored configuration is treated as no gateway.
    return null;
  }
}

/**
 * Decide whether a request is AI Credits traffic or goes to the owner's AI
 * gateway. Only Cowork session tokens with the cloud gateway flag on read
 * anything; everything else returns `credits` without a lookup.
 */
export async function resolveCloudGatewayRoute(input: {
  source: BilledSource;
  wireApi: GatewayWireApi;
  modelId: string | undefined;
  requestId: string;
}): Promise<CloudGatewayRoute> {
  const { source, wireApi, modelId, requestId } = input;
  if (modelId?.startsWith(BYOK_MODEL_PREFIX) === true)
    return resolveProviderKeyRoute({ ...input, modelId });
  const byog = modelId?.startsWith(BYOG_MODEL_PREFIX) === true;
  if (!byog && !source.session) return { kind: 'credits' };
  const coreSessionId = source.session?.coreSessionId ?? null;
  const refuse = (code: CloudGatewayErrorCode, reason: string) => {
    logger.warn('cloud_gateway_refused', {
      requestId,
      coreSessionId,
      code,
      reason,
    });
    return {
      kind: 'refused' as const,
      response: cloudGatewayErrorResponse(code, requestId),
    };
  };
  // Gateway models exist only for cloud chats, which use Cowork session tokens.
  if (!source.session || !source.user)
    return byog
      ? refuse('gateway_model_not_offered', 'token_kind')
      : { kind: 'credits' };
  if (!(await isCloudAiGatewayEnabled(source.user)))
    return byog
      ? refuse('gateway_feature_off', 'flag_off')
      : { kind: 'credits' };

  const owner = await readOwnerGateway(source);
  if (owner && 'refusal' in owner)
    return byog
      ? { kind: 'owner_refused', refusal: owner.refusal }
      : { kind: 'credits' };
  if (!byog) {
    return owner?.gateway.onlyThisGateway
      ? refuse('gateway_required', 'only_gateway')
      : { kind: 'credits' };
  }
  if (!owner) return refuse('gateway_model_not_offered', 'no_gateway');
  const model = resolveByogModelGatewayId(modelId ?? '', {
    userId: source.userId,
    organizationId: owner.organizationId,
    models: owner.gateway.models,
  });
  if (!model) return refuse('gateway_model_not_offered', 'unknown_model');
  if (model.harness !== (wireApi === 'anthropic-messages' ? 'claude' : 'codex'))
    return refuse('gateway_model_not_offered', 'harness_mismatch');

  const key = await resolveCloudGatewayKey({
    userId: source.userId,
    organizationId: owner.organizationId,
  });
  if (!key.ok) {
    switch (key.reason) {
      case 'flag_off':
      case 'user_unavailable':
        return refuse('gateway_feature_off', key.reason);
      case 'no_key':
      case 'stale_url':
      case 'decrypt_failed':
        return refuse('gateway_key_missing', key.reason);
      case 'not_member':
      case 'gateway_off':
        return refuse('gateway_model_not_offered', key.reason);
    }
  }
  return {
    kind: 'byog',
    target: {
      userId: source.userId,
      organizationId: owner.organizationId,
      coreSessionId,
      upstreamModel: model.gatewayId,
      stripCacheControl: !owner.gateway.promptCachePassthrough,
      apiKey: key.apiKey,
      baseUrl: key.baseUrl,
      gatewayKind: owner.gatewayKind,
      keyRevision: key.keyRevision,
    },
  };
}

/**
 * Route a `byok/` model: a Cowork session token for a person, the
 * provider-keys flag, a verified Personal work owner, a harness that matches
 * the wire API, no "only this gateway" rule, and a usable key. Every failure
 * is a marked refusal; it never falls back to AI Credits.
 */
async function resolveProviderKeyRoute(input: {
  source: BilledSource;
  wireApi: GatewayWireApi;
  modelId: string;
  requestId: string;
}): Promise<CloudGatewayRoute> {
  const { source, wireApi, modelId, requestId } = input;
  const coreSessionId = source.session?.coreSessionId ?? null;
  const refuse = (
    code: CloudGatewayErrorCode,
    reason: string,
    provider?: ProviderKeyProvider,
  ) => {
    logger.warn('cloud_provider_key_refused', {
      requestId,
      coreSessionId,
      code,
      reason,
      ...(provider ? { provider } : {}),
    });
    return {
      kind: 'refused' as const,
      response: cloudGatewayErrorResponse(
        code,
        requestId,
        undefined,
        provider,
        reason === 'rejected',
      ),
    };
  };
  // Own-key models exist only for cloud chats, which use Cowork session tokens.
  if (!source.session || !source.user)
    return refuse('provider_model_unavailable', 'token_kind');
  if (!(await isCloudProviderKeysEnabled(source.user)))
    return refuse('provider_key_feature_off', 'flag_off');
  const resolution = await resolveSourceWorkOwner(source);
  if (resolution.status === 'refused')
    return { kind: 'owner_refused', refusal: resolution };
  if (resolution.status !== 'verified' || resolution.owner.kind !== 'personal')
    return refuse('provider_key_owner_unsupported', resolution.status);
  // Provider keys never override "only this gateway".
  if (await isCloudAiGatewayEnabled(source.user)) {
    const owner = await readOwnerGateway(source, resolution);
    if (owner && 'gateway' in owner && owner.gateway.onlyThisGateway)
      return refuse('gateway_required', 'only_gateway');
  }
  const model = resolveByokModelGatewayId(modelId, {
    userId: source.userId,
    models: await loadProviderKeyTwins(),
  });
  if (!model) return refuse('provider_model_unavailable', 'unknown_model');
  if (
    PROVIDER_KEY_HARNESS[model.provider] !==
    (wireApi === 'anthropic-messages' ? 'claude' : 'codex')
  )
    return refuse('provider_model_unavailable', 'harness_mismatch');
  const key = await resolveProviderKey({
    userId: source.userId,
    provider: model.provider,
  });
  if (!key.ok)
    return key.reason === 'flag_off' || key.reason === 'user_unavailable'
      ? refuse('provider_key_feature_off', key.reason, model.provider)
      : refuse('provider_key_missing', key.reason, model.provider);
  if (
    key.modelsListed &&
    !providerModelListed(model.providerModelId, key.modelIds)
  )
    return refuse('provider_model_unavailable', 'not_listed', model.provider);
  const policyOwner: VerifiedWorkOwner = resolution.owner;
  if (
    await isModelBlockedForUser(
      source.userId,
      model.hostedGatewayId,
      policyOwner,
    )
  )
    return refuse('provider_model_unavailable', 'policy', model.provider);
  return {
    kind: 'provider_key',
    target: {
      userId: source.userId,
      provider: model.provider,
      coreSessionId,
      upstreamModel: model.providerModelId,
      apiKey: key.apiKey,
      baseUrl: PROVIDER_KEY_UPSTREAM.origins[model.provider],
      keyRevision: key.revision,
    },
  };
}

/** Claude SDK headers desktop's broker passes upstream (`gateway-broker-routes.ts`). */
const CLAUDE_FORWARD_HEADERS = [
  'accept',
  'anthropic-beta',
  'anthropic-version',
  'user-agent',
  'x-stainless-arch',
  'x-stainless-lang',
  'x-stainless-os',
  'x-stainless-package-version',
  'x-stainless-retry-count',
  'x-stainless-runtime',
  'x-stainless-runtime-version',
  'x-stainless-timeout',
];
/** Desktop's Codex broker forwards only the Responses Lite marker. */
const CODEX_FORWARD_HEADERS = [
  'accept',
  'x-openai-internal-codex-responses-lite',
];

/** Response headers that describe this hop's connection, not the payload. */
const HOP_RESPONSE_HEADERS = [
  'connection',
  'content-length',
  'keep-alive',
  'transfer-encoding',
];

function stripCacheControl(root: unknown): void {
  const pending: unknown[] = [root];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value !== 'object' || value === null) continue;
    if (!Array.isArray(value)) Reflect.deleteProperty(value, 'cache_control');
    for (const child of Object.values(value)) pending.push(child);
  }
}

function upstreamUrl(
  baseUrl: string,
  wireApi: GatewayWireApi,
  pathSegments: readonly string[],
  search: string,
): string {
  if (wireApi === 'responses') return `${baseUrl}/v1/responses`;
  const countTokens = pathSegments.at(-1) === 'count_tokens';
  // Desktop allows only Claude Code's `?beta=true` query.
  return `${baseUrl}/v1/messages${countTokens ? '/count_tokens' : ''}${search === '?beta=true' ? search : ''}`;
}

/**
 * Release the concurrency slot exactly once, when the relayed body settles, and
 * fail the stream when the gateway sends nothing for the idle timeout.
 */
function releaseOnSettle(
  body: ReadableStream<Uint8Array>,
  release: () => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let released = false;
  const settle = (): void => {
    if (released) return;
    released = true;
    release();
  };
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller): Promise<void> {
        let stalled = false;
        const idle = setTimeout(() => {
          stalled = true;
          void reader.cancel().catch(() => {});
        }, UPSTREAM_BODY_IDLE_TIMEOUT_MS);
        try {
          const result = await reader.read();
          if (stalled) throw new Error('AI gateway response stalled');
          if (result.done) {
            settle();
            controller.close();
            return;
          }
          controller.enqueue(result.value);
        } catch (error) {
          settle();
          controller.error(error);
        } finally {
          clearTimeout(idle);
        }
      },
      async cancel(reason): Promise<void> {
        settle();
        await reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}

/** The provider's billing refusal: OpenAI's quota, Anthropic's low balance. */
function isProviderBillingError(payload: unknown): boolean {
  const { errorType, errorCode } = readGatewayErrorIdentity(payload);
  if (errorCode === 'insufficient_quota' || errorType === 'insufficient_quota')
    return true;
  const error =
    typeof payload === 'object' && payload !== null && 'error' in payload
      ? payload.error
      : undefined;
  const message =
    typeof error === 'object' &&
    error !== null &&
    'message' in error &&
    typeof error.message === 'string'
      ? error.message
      : '';
  return /credit balance is too low/i.test(message);
}

/** `value` with every occurrence of `apiKey` in its strings redacted. */
function withoutKey(value: unknown, apiKey: string): unknown {
  if (typeof value === 'string') return value.replaceAll(apiKey, '[redacted]');
  if (Array.isArray(value))
    return value.map((item) => withoutKey(item, apiKey));
  if (typeof value === 'object' && value !== null)
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        withoutKey(item, apiKey),
      ]),
    );
  return value;
}

type ProviderResponseOutcome =
  | {
      kind: 'refused';
      code: CloudGatewayErrorCode;
      identity: ReturnType<typeof readGatewayErrorIdentity>;
    }
  | { kind: 'forward'; upstream: Response };

/**
 * A provider's error status as a marked refusal, or the response to relay.
 * Only refusals the person can act on are mapped; ordinary 429 and 5xx pass
 * through unchanged, so the harness retries them as usual. OpenAI reports an
 * exhausted quota as a 429, so a 429 (and Anthropic's 400) is classified by
 * its body first and then relayed with that same body.
 */
async function classifyProviderResponse(
  upstream: Response,
  target: ProviderKeyTarget,
  requestId: string,
): Promise<ProviderResponseOutcome> {
  const refused = async (
    code: CloudGatewayErrorCode,
    payload?: unknown,
  ): Promise<ProviderResponseOutcome> => {
    await upstream.body?.cancel().catch(() => {});
    return {
      kind: 'refused',
      code,
      identity: readGatewayErrorIdentity(payload),
    };
  };
  switch (upstream.status) {
    case 401:
      await markProviderKeyRejected({
        userId: target.userId,
        provider: target.provider,
        revision: target.keyRevision,
      }).catch((error: unknown) => {
        logger.error('cloud_provider_key_mark_failed', {
          requestId,
          errorName: error instanceof Error ? error.name : typeof error,
        });
      });
      return refused('provider_key_rejected');
    case 402:
      return refused('provider_billing');
    case 403:
      // A refusal of this request (model access, organization policy), not
      // of the key: the key stays usable. Only a 401 marks it rejected. The
      // save probe reads an Anthropic 403 as rejected because its request,
      // listing models, is one every usable key may make.
      return refused('provider_refused');
    case 404:
      return refused('provider_model_unavailable');
    case 400:
    case 429: {
      if (!upstream.headers.get('content-type')?.includes('application/json'))
        return { kind: 'forward', upstream };
      const payload = await readGatewayErrorPayload(upstream);
      if (isProviderBillingError(payload))
        return refused('provider_billing', payload);
      await upstream.body?.cancel().catch(() => {});
      const headers = new Headers(upstream.headers);
      // The body below is this relay's own serialization: no upstream length
      // or encoding describes it.
      headers.delete('content-length');
      headers.delete('content-encoding');
      // An unreadable payload (oversize or timed out) relays no body, so it
      // must not claim to be JSON.
      if (payload === undefined) headers.delete('content-type');
      // A provider that echoes request headers must not hand the person's
      // key to the harness, as the gateway path's refusal message ensures.
      return {
        kind: 'forward',
        upstream: new Response(
          payload === undefined
            ? null
            : JSON.stringify(withoutKey(payload, target.apiKey)),
          { status: upstream.status, headers },
        ),
      };
    }
    default:
      return { kind: 'forward', upstream };
  }
}

/**
 * Forward one `byog/` request to the owner's gateway, or one `byok/` request
 * to Anthropic or OpenAI with the person's key, through the DNS-pinned public
 * HTTPS transport. The inbound `authorization` (the session token) is never
 * forwarded: headers are built from scratch. The caller holds the concurrency
 * slot; `release` frees it on every path. No AI Credits state is read or
 * written.
 */
export async function forwardToOwnModelUpstream(input: {
  target: OwnModelUpstreamTarget;
  request: Request;
  wireApi: GatewayWireApi;
  pathSegments: readonly string[];
  bodyScanMode: 'prefix' | 'full';
  requestId: string;
  release: () => void;
  onTransmit: () => void;
}): Promise<Response> {
  const { target, request, wireApi, requestId } = input;
  const providerKey = target.kind === 'provider_key';
  const provider = providerKey ? target.provider : undefined;
  const refusal = (code: CloudGatewayErrorCode, gatewayMessage?: string) =>
    cloudGatewayErrorResponse(code, requestId, gatewayMessage, provider);
  let handedOff = false;
  const log = (event: string, fields: Record<string, unknown>): void =>
    logger.info(event, {
      requestId,
      coreSessionId: target.coreSessionId,
      ...(target.kind === 'gateway'
        ? { organizationId: target.organizationId }
        : { provider: target.provider }),
      wireApi,
      ...fields,
    });
  try {
    let payload: unknown;
    try {
      payload = JSON.parse(
        await readBodyText(
          input.bodyScanMode === 'prefix'
            ? guardRoutingFields(request.body)
            : request.body,
          MAX_PROXY_REQUEST_BODY_BYTES,
        ),
      );
    } catch (error) {
      return error instanceof RequestBodyTooLargeError
        ? Response.json(
            { error: 'LLM proxy request is too large.' },
            { status: 413 },
          )
        : Response.json(
            { error: 'LLM proxy request is not valid JSON.' },
            { status: 400 },
          );
    }
    if (
      typeof payload !== 'object' ||
      payload === null ||
      Array.isArray(payload)
    )
      return Response.json(
        { error: 'LLM proxy request is not valid JSON.' },
        { status: 400 },
      );
    Reflect.set(payload, 'model', target.upstreamModel);
    // Provider keys keep `cache_control` and `prompt_cache_key` as sent.
    if (target.kind === 'gateway' && target.stripCacheControl)
      stripCacheControl(payload);

    // IBM Bob answers only Chat Completions: the shared adapter translates
    // the harness's request and Bob's answer, as desktop's broker does.
    let bob: Extract<BobPreparedRequest, { kind: 'forward' }> | undefined;
    if (
      target.kind === 'gateway' &&
      gatewayInferenceAdapter(target.baseUrl, target.gatewayKind) === 'ibm-bob'
    ) {
      const prepared = prepareBobRequest(
        wireApi,
        new TextEncoder().encode(stringifyJson(payload)),
        { countTokens: input.pathSegments.at(-1) === 'count_tokens' },
      );
      if (prepared.kind === 'respond') {
        log('cloud_gateway_adapter_refused', {
          status: prepared.response.status,
        });
        return prepared.response;
      }
      bob = prepared;
    }

    const headers: Record<string, string> = bob
      ? ibmBobRequestHeaders(target.apiKey, ibmBobWebUserAgent())
      : {
          'content-type': 'application/json',
          // Anthropic takes its key as `x-api-key`, never `authorization`.
          ...(target.kind === 'provider_key' && target.provider === 'anthropic'
            ? { 'x-api-key': target.apiKey }
            : { authorization: `Bearer ${target.apiKey}` }),
        };
    for (const name of bob
      ? []
      : wireApi === 'anthropic-messages'
        ? CLAUDE_FORWARD_HEADERS
        : CODEX_FORWARD_HEADERS) {
      const value = request.headers.get(name);
      if (value !== null) headers[name] = value;
    }

    const headersTimeout = new AbortController();
    const timer = setTimeout(
      () => headersTimeout.abort(),
      UPSTREAM_HEADERS_TIMEOUT_MS,
    );
    const unreachable: CloudGatewayErrorCode = providerKey
      ? 'provider_unreachable'
      : 'gateway_unreachable';
    let upstream: Response;
    try {
      input.onTransmit();
      upstream = await fetchPublicHttpsStream(
        bob
          ? `${target.baseUrl}${IBM_BOB_CHAT_COMPLETIONS_PATH}`
          : upstreamUrl(
              target.baseUrl,
              wireApi,
              input.pathSegments,
              new URL(request.url).search,
            ),
        {
          method: 'POST',
          headers,
          body: bob ? bob.body : stringifyJson(payload),
        },
        {
          signal: AbortSignal.any([request.signal, headersTimeout.signal]),
          connectTimeoutMs: UPSTREAM_CONNECT_TIMEOUT_MS,
        },
      );
    } catch (error) {
      // `blocked` (a refused address or URL) tells staging logs a permanent
      // refusal from a network failure. The error text can carry the hostname,
      // so only its class is logged.
      const blocked = error instanceof PublicHttpsFetchError;
      log('cloud_gateway_unreachable', {
        code: unreachable,
        blocked,
        errorName: error instanceof Error ? error.name : typeof error,
        clientAborted: request.signal.aborted,
      });
      return refusal(unreachable);
    } finally {
      clearTimeout(timer);
    }

    const markRejected = async (): Promise<void> => {
      if (target.kind !== 'gateway') return;
      await markCloudGatewayKeyRejected({
        userId: target.userId,
        organizationId: target.organizationId,
        keyRevision: target.keyRevision,
      }).catch((error: unknown) => {
        logger.error('cloud_gateway_key_mark_failed', { requestId, error });
      });
    };
    if (upstream.status >= 300 && upstream.status < 400) {
      await upstream.body?.cancel().catch(() => {});
      log('cloud_gateway_redirect_refused', {
        code: unreachable,
        status: upstream.status,
      });
      return refusal(unreachable);
    }
    if (target.kind === 'provider_key') {
      const outcome = await classifyProviderResponse(
        upstream,
        target,
        requestId,
      );
      if (outcome.kind === 'refused') {
        log('cloud_provider_key_upstream_refused', {
          code: outcome.code,
          status: upstream.status,
          ...outcome.identity,
        });
        return refusal(outcome.code);
      }
      upstream = outcome.upstream;
    } else if (bob) {
      // Classified before any key bookkeeping: only Bob's own 401 rejects the
      // key. An HTML 401 or 403 is its network edge and keeps it, and an HTML
      // 429 or 5xx is translated with its status, so the harness retries it.
      const adapted = await adaptBobResponse(bob, upstream, {
        redact: [target.apiKey],
      });
      if (adapted.failure === 'credential') {
        log('cloud_gateway_key_rejected', {
          code: 'gateway_key_rejected',
          status: upstream.status,
          adapter: 'ibm-bob',
        });
        await markRejected();
        return refusal('gateway_key_rejected');
      }
      if (adapted.failure === 'perimeter' || adapted.failure === 'refused') {
        const gatewayMessage =
          adapted.failure === 'perimeter'
            ? IBM_BOB_PERIMETER_MESSAGE
            : readGatewayRefusalMessage(
                { error: { message: adapted.message } },
                target.apiKey,
              );
        log('cloud_gateway_upstream_refused', {
          code: 'gateway_refused',
          status: upstream.status,
          adapter: 'ibm-bob',
          perimeter: adapted.failure === 'perimeter',
        });
        return refusal('gateway_refused', gatewayMessage);
      }
      upstream = adapted.response;
    } else {
      // A 402 or 403 is the gateway refusing this account or model (Vercel's
      // free tier answers 403), not a bad key: its own message says what to do.
      if (upstream.status === 402 || upstream.status === 403) {
        const payload = await readGatewayErrorPayload(upstream);
        await upstream.body?.cancel().catch(() => {});
        const gatewayMessage = readGatewayRefusalMessage(
          payload,
          target.apiKey,
        );
        log('cloud_gateway_upstream_refused', {
          code: 'gateway_refused',
          status: upstream.status,
          ...readGatewayErrorIdentity(payload),
          gatewayMessage,
        });
        return refusal('gateway_refused', gatewayMessage);
      }
      if (upstream.status === 401) {
        await upstream.body?.cancel().catch(() => {});
        log('cloud_gateway_key_rejected', {
          code: 'gateway_key_rejected',
          status: upstream.status,
        });
        await markRejected();
        return refusal('gateway_key_rejected');
      }
    }

    log('cloud_gateway_forwarded', { status: upstream.status });
    const responseHeaders = new Headers(upstream.headers);
    for (const name of HOP_RESPONSE_HEADERS) responseHeaders.delete(name);
    responseHeaders.set('cache-control', 'no-cache, no-transform');
    if (!upstream.body)
      return new Response(null, {
        status: upstream.status,
        headers: responseHeaders,
      });
    handedOff = true;
    return new Response(releaseOnSettle(upstream.body, input.release), {
      status: upstream.status,
      headers: responseHeaders,
    });
  } finally {
    if (!handedOff) input.release();
  }
}
