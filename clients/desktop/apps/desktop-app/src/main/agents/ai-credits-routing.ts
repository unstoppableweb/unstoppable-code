import { PipelineCreditsRefusalError } from '@canopy/execution-engine/pipelines/credits-refusal';
import {
  MODEL_LIBRARY_PROTOCOL_HEADER,
  MODEL_LIBRARY_PROTOCOL_VERSION,
} from '@canopy/protocol/models';

import {
  AI_CREDITS_ATTRIBUTION_WORKSPACE_HEADER,
  AI_CREDITS_ATTRIBUTION_WORKTREE_HEADER,
  AI_CREDITS_ORG_PROJECT_HEADER,
  AI_CREDITS_WORK_OWNER_HEADER,
  type GatewayModelEntry,
  type WorkOwner,
} from '@canopy/protocol/llm-gateway';
import { serializeWorkspaceContext } from '@canopy/protocol/workspace-context';
import { BRAND } from '@canopy/brand/current';
import type { AiGatewayHarness } from '@canopy/protocol/ai-gateway-models';
import {
  isUnavailableModelSelection,
  resolveGatewayModelEntry,
  resolveOwnerGatewayModelId,
} from '@canopy/execution-engine/lib/gateway-model-availability';
export {
  isRemovedGatewayOnlyModel,
  resolveGatewayModelEntry,
} from '@canopy/execution-engine/lib/gateway-model-availability';
import type {
  AgentProviderType,
  AiCreditsRoutingMode,
  AiCreditsRoutingState,
  AiCreditsRoutingStatusEventData,
  AiCreditsNoBillingSourceEventData,
  AiCreditsUsageLimitEventData,
  ModelHarness,
} from '@canopy/desktop-shared/types';
import {
  AI_CREDITS_ROUTING_STATUS_EVENT_TYPE,
  AI_CREDITS_NO_BILLING_SOURCE_EVENT_TYPE,
  AI_CREDITS_USAGE_LIMIT_EVENT_TYPE,
  buildAiCreditsRequiredError,
  DEFAULT_CLAUDE_MODEL,
  DEFAULT_CODEX_MODEL,
  DEFAULT_CREDITS_CODEX_MODEL,
  getGatewayModelEntries,
  resolveModelAlias,
} from '@canopy/desktop-shared/types';
import type { CodexConfig } from '@canopy/execution-engine/lib/codex-model-config';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import { aiCreditsOutrankAccountProxy } from '@canopy/desktop-shared/lib/account-proxy';
import { hasUserSuppliedProviderCredential } from './user-supplied-credential';
import { HelperNoBillingSourceError } from '@canopy/desktop-shared/node/agent/helper-no-billing-source';
import { getCanopyCloudBaseUrl } from '../canopy-cloud/config';
import {
  isCanopyCloudAccountReadDegraded,
  loadCanopyCloudAccount,
  subscribeCanopyCloudAccountChanges,
} from '../lib/canopy-cloud-account-store';
import {
  readPreferencesFile,
  readPreferencesFileDetailed,
} from '../lib/preferences-store';
import { loadNativeAiCreditsAvailability } from '../ipc/settings';
import { readWorkspaceIndexEntry } from '../lib/sidebar-items';
import {
  readWorkspaceOwnership,
  readWorkspaceWorktrees,
} from '../lib/workspace-persistence';
import { isProviderNativelyAuthenticatedForRouting } from '../auth/provider-auth-state';
import { registerAiCreditsRoutingModeCommitApplier } from '../account-proxy/preference-commits';
import { isProviderQuotaReached } from './ai-credits-quota-state';
import {
  billedProviderFor,
  effectiveTabAiCreditsRouting,
} from './effective-ai-credits-routing';
import { getCodexGatewayProxyService } from '@canopy/core-runtime/node/agent/providers/codex';
import { createHash, randomUUID } from 'node:crypto';
import { PIPELINE_GATEWAY_SURVIVAL } from '../lib/pipeline-gateway-survival';
import {
  createModelGatewayLeaseLedger,
  leaseModelGatewayCredential,
  rejectLeasedModelGatewayCredential,
} from '../canopy-runtime/model-gateway-custody-callers';
import {
  checkModelGatewayRoute,
  getModelGatewayRequirementForOwner,
  readLocalModelGatewayProjection,
  readLocalModelGatewayProjectionStatus,
} from '../lib/model-gateway-state';
import { readModelGatewayDeviceOptOutsForRouting } from '../lib/model-gateway-device-use';
import {
  isModelBlockedByCurrentPolicy,
  readModelPolicyDecision,
  readOrgModelPolicyActivityForStoredAccount,
  isStoredModelPolicyReadDegraded,
} from '../lib/model-policy-state';
import { effectivePersonalModelGateway } from '@canopy/desktop-shared/lib/org-model-gateway';
import { getMockLlmOrigin } from '../lib/e2e-mock-control-plane';
import { agentHostHooks } from '@canopy/core-runtime/node/agent/host-hooks';
import { logMainProcessError } from '../lib/main-process-logging';
import {
  resolveBackgroundWorkOwner,
  resolveInvocationWorkOwner,
  resolveNavigationWorkOwner,
  resolveSessionWorkOwner,
  type WorkOwnerSession,
} from './work-owner';
import {
  CLAUDE_BROKER_ALLOWED_PATHS,
  CLAUDE_BROKER_ALLOWED_QUERIES,
  CLAUDE_BROKER_FORWARD_HEADERS,
  CODEX_BROKER_ALLOWED_PATHS,
  LOOPBACK_BROKER_AUTH_TOKEN,
} from '@canopy/desktop-shared/node/agent/gateway-broker-routes';
import { buildAiCreditsProxyBaseUrl } from '@canopy/core-runtime/node/model-broker/broker-routes';
import type { GatewayInferenceAdapter } from '@canopy/core-runtime/node/model-broker/gateway-proxy';
import { gatewayInferenceAdapter } from '@canopy/protocol/model-gateway/presets';
import { ibmBobDesktopUserAgent } from '../lib/ibm-bob-client';
import {
  accountProxyChatUsesNativeSignIn,
  prepareAccountProxyChatRoutes,
} from '../account-proxy/chat-pins-lazy';
import {
  resolveAccountProxySessionRoute,
  previewAccountProxySessionRoute,
} from '../account-proxy/routing';

export type PipelineNativeRoutingInspection =
  | { readonly kind: 'native'; readonly governed?: true }
  | {
      readonly kind: 'ai-credits';
      readonly runtimeModel: string;
      readonly governed?: true;
    }
  | {
      readonly kind: 'gateway';
      readonly runtimeModel: string;
      readonly variant: 'account' | 'device';
      readonly organizationId: string;
      readonly gatewayId?: string;
      readonly governed?: true;
    }
  | {
      readonly kind: 'app-dependent';
      readonly reason:
        | 'policy'
        | 'gateway'
        | 'account-proxy'
        | 'ai-credits'
        | 'ai-credits-on-quota'
        | 'unknown';
      readonly accountGateway?: true;
    };

interface RoutingInspector {
  readonly report: (decision: PipelineNativeRoutingInspection) => void;
  readonly managed: boolean;
}

export async function inspectPipelineNativeRouting(
  model: string | undefined,
  provider: 'claude' | 'codex',
  options: ResolveAiCreditsRoutingOverrideOptions,
  managed = false,
): Promise<PipelineNativeRoutingInspection> {
  let decision: PipelineNativeRoutingInspection = {
    kind: 'app-dependent',
    reason: 'unknown',
  };
  try {
    await resolveRoutingOverride(
      model,
      provider,
      undefined,
      undefined,
      options,
      {
        managed,
        report: (value): void => {
          decision = value;
        },
      },
    );
  } catch {
    return { kind: 'app-dependent', reason: 'unknown' };
  }
  return decision;
}

async function inspectGatewayRoute(
  entry: GatewayModelEntry,
  managed: boolean,
): Promise<
  | Extract<PipelineNativeRoutingInspection, { kind: 'gateway' }>
  | 'needs-account'
  | undefined
> {
  const organizationId = entry.organizationId?.toLowerCase();
  if (!organizationId || !entry.baseUrl) return undefined;
  const account = await loadCanopyCloudAccount();
  const local = account?.personalOrganizationId
    ? null
    : await readLocalModelGatewayProjection();
  const variant =
    local?.organizationId.toLowerCase() === organizationId
      ? 'device'
      : 'account';
  if (variant === 'account' && !managed) return 'needs-account';
  return {
    kind: 'gateway',
    runtimeModel: entry.gatewayId,
    variant,
    organizationId,
    ...(entry.aiGatewayId ? { gatewayId: entry.aiGatewayId } : {}),
  };
}

export const AI_CREDITS_CODEX_PROVIDER_ID = 'canopy_ai_credits';
export const ORG_GATEWAY_CODEX_PROVIDER_ID = 'canopy_org_gateway';

export interface AiCreditsRoutingContext {
  cskToken: string;
  accountIdentity: string;
  email: string | null;
  creditsEligible: boolean;
  creditsEligibilityKnown: boolean;
  cloudBaseUrl: string;
  guestPrincipal: boolean;
}

export interface AiCreditsAttribution {
  workspaceName?: string;
  worktreeName?: string;
  workOwner?: WorkOwner;
  organizationProjectId?: string;
}

export function attributionHeaderPairs(
  attribution: AiCreditsAttribution | undefined,
): Array<[string, string]> {
  const pairs: Array<[string, string]> = [
    [MODEL_LIBRARY_PROTOCOL_HEADER, String(MODEL_LIBRARY_PROTOCOL_VERSION)],
  ];
  if (!attribution) return pairs;
  if (attribution.workspaceName) {
    pairs.push([
      AI_CREDITS_ATTRIBUTION_WORKSPACE_HEADER,
      encodeURIComponent(attribution.workspaceName),
    ]);
  }
  if (attribution.worktreeName) {
    pairs.push([
      AI_CREDITS_ATTRIBUTION_WORKTREE_HEADER,
      encodeURIComponent(attribution.worktreeName),
    ]);
  }
  if (attribution.workOwner) {
    pairs.push([
      AI_CREDITS_WORK_OWNER_HEADER,
      serializeWorkspaceContext(attribution.workOwner),
    ]);
  }
  if (attribution.organizationProjectId) {
    pairs.push([
      AI_CREDITS_ORG_PROJECT_HEADER,
      attribution.organizationProjectId,
    ]);
  }
  return pairs;
}

export async function resolveAiCreditsAttribution(
  projectId: string,
  worktreeId: string,
): Promise<AiCreditsAttribution> {
  const [indexEntry, worktrees, ownership] = await Promise.all([
    readWorkspaceIndexEntry(projectId).catch(() => null),
    readWorkspaceWorktrees(projectId).catch(() => []),
    readWorkspaceOwnership(projectId).catch(() => null),
  ]);
  const worktree = worktrees.find((entry) => entry.uuid === worktreeId);
  return {
    ...(indexEntry?.name ? { workspaceName: indexEntry.name } : {}),
    ...(worktree?.branchName ? { worktreeName: worktree.branchName } : {}),
    ...(ownership?.authority === 'ok' && ownership.owner
      ? { organizationProjectId: ownership.owner.projectId }
      : {}),
  };
}

export async function resolveSessionAiCreditsAttribution(
  session: WorkOwnerSession,
): Promise<AiCreditsAttribution> {
  const [names, workOwner] = await Promise.all([
    resolveAiCreditsAttribution(session.projectId, session.worktreeId),
    resolveSessionWorkOwner(session),
  ]);
  return { ...names, ...(workOwner ? { workOwner } : {}) };
}

export function buildProxyBaseUrl(
  cloudBaseUrl: string,
  harness: AiGatewayHarness,
): string {
  return buildAiCreditsProxyBaseUrl(cloudBaseUrl, harness);
}

export function orgGatewayInferenceAdapterOption(
  entry: Pick<GatewayModelEntry, 'baseUrl' | 'gatewayKind'>,
): { inferenceAdapter?: GatewayInferenceAdapter } {
  return gatewayInferenceAdapter(entry.baseUrl, entry.gatewayKind) === 'ibm-bob'
    ? {
        inferenceAdapter: {
          kind: 'ibm-bob',
          userAgent: ibmBobDesktopUserAgent(),
        },
      }
    : {};
}

export function buildOrgGatewayCodexBaseUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/v1`;
}

export { hasUserSuppliedProviderCredential };

export interface ClaudeProxyEnvOptions {
  guestPrincipal?: boolean;
}

const CLAUDE_SIDE_MODEL_ENV_NAMES = [
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'CLAUDE_CODE_SUBAGENT_MODEL',
] as const;

export function buildClaudeProxyEnv(
  entry: GatewayModelEntry,
  cskToken: string,
  cloudBaseUrl: string,
  attribution?: AiCreditsAttribution,
  options?: ClaudeProxyEnvOptions,
): Record<string, string> {
  return buildClaudeProxyEnvForBaseUrl(
    entry,
    cskToken,
    buildProxyBaseUrl(cloudBaseUrl, 'claude'),
    attribution,
    options,
  );
}

export function buildClaudeProxyEnvForBaseUrl(
  entry: GatewayModelEntry,
  authToken: string,
  proxyBaseUrl: string,
  attribution?: AiCreditsAttribution,
  options?: ClaudeProxyEnvOptions,
): Record<string, string> {
  const env: Record<string, string> = {
    ANTHROPIC_BASE_URL: proxyBaseUrl,
    ANTHROPIC_AUTH_TOKEN: authToken,
    ANTHROPIC_API_KEY: '',
    CLAUDE_CODE_INLINE_TOOLS: 'false',
  };
  if (options?.guestPrincipal === true) {
    for (const name of CLAUDE_SIDE_MODEL_ENV_NAMES) {
      env[name] = entry.gatewayId;
    }
    env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE = '1';
  }
  if (!entry.gatewayId.startsWith('anthropic/')) {
    env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS = '1';
  }
  if (
    entry.origin === 'org-gateway' &&
    entry.promptCachePassthrough === false
  ) {
    env.DISABLE_PROMPT_CACHING = '1';
  }
  const attributionHeaders = attributionHeaderPairs(attribution);
  if (attributionHeaders.length > 0) {
    env.ANTHROPIC_CUSTOM_HEADERS = attributionHeaders
      .map(([name, value]) => `${name}: ${value}`)
      .join('\n');
  }
  return env;
}

function orgGatewayClaudeSideModelEnv(
  entry: GatewayModelEntry,
): Record<string, string> {
  const siblings = getGatewayModelEntries().filter(
    (candidate) =>
      candidate.origin === 'org-gateway' &&
      candidate.organizationId === entry.organizationId &&
      candidate.aiGatewayId === entry.aiGatewayId &&
      candidate.recommendedHarness === 'claude' &&
      !isModelBlockedByCurrentPolicy(candidate.modelId),
  );
  const isTier = (gatewayId: string, name: string): boolean =>
    new RegExp(`(^|[/._-])${name}([/._-]|$)`).test(gatewayId.toLowerCase());
  const tier = (name: 'haiku' | 'sonnet' | 'opus'): string =>
    isTier(entry.gatewayId, name)
      ? entry.gatewayId
      : (siblings
          .map((candidate) => candidate.gatewayId)
          .filter((gatewayId) => isTier(gatewayId, name))
          .sort((left, right) =>
            right.localeCompare(left, undefined, { numeric: true }),
          )[0] ?? entry.gatewayId);
  const haiku = tier('haiku');
  return {
    ANTHROPIC_DEFAULT_HAIKU_MODEL: haiku,
    ANTHROPIC_DEFAULT_SONNET_MODEL: tier('sonnet'),
    ANTHROPIC_DEFAULT_OPUS_MODEL: tier('opus'),
    ANTHROPIC_SMALL_FAST_MODEL: haiku,
  };
}

export async function buildBrokeredOrgGatewayClaudeEnv(
  entry: GatewayModelEntry,
  sessionId: string,
  requestBaseUrl: string,
  attribution?: AiCreditsAttribution,
  trackGatewayTurn = false,
): Promise<Record<string, string>> {
  if (
    entry.origin !== 'org-gateway' ||
    !entry.organizationId ||
    !entry.baseUrl
  ) {
    throw new Error('The AI gateway route is incomplete.');
  }
  const route = await getCodexGatewayProxyService().registerRoute({
    sessionId,
    upstreamUrl: requestBaseUrl,
    trackGatewayTurn,
    allowedPaths: CLAUDE_BROKER_ALLOWED_PATHS,
    allowedQueries: CLAUDE_BROKER_ALLOWED_QUERIES,
    ...orgGatewayBrokerCredential(entry.organizationId, entry),
    forwardHeaders: CLAUDE_BROKER_FORWARD_HEADERS,
    stripCacheControl: entry.promptCachePassthrough === false,
    ...orgGatewayInferenceAdapterOption(entry),
  });
  return {
    ...buildClaudeProxyEnvForBaseUrl(
      entry,
      LOOPBACK_BROKER_AUTH_TOKEN,
      route.baseUrl,
      attribution,
    ),
    ...orgGatewayClaudeSideModelEnv(entry),
  };
}

export function buildCodexProxyConfigObject(
  entry: GatewayModelEntry,
  proxyBaseUrl: string,
  attribution?: AiCreditsAttribution,
): CodexConfig {
  const providerId =
    entry.origin === 'org-gateway'
      ? ORG_GATEWAY_CODEX_PROVIDER_ID
      : AI_CREDITS_CODEX_PROVIDER_ID;
  const httpHeaders: Record<string, string> = {};
  for (const [name, value] of attributionHeaderPairs(attribution)) {
    httpHeaders[name] = value;
  }
  return {
    model_provider: providerId,
    model: entry.gatewayId,
    model_providers: {
      [providerId]: {
        name:
          entry.origin === 'org-gateway'
            ? 'Organization Gateway'
            : `${BRAND.displayName} AI Credits`,
        base_url: proxyBaseUrl,
        wire_api: 'responses',
        requires_openai_auth: false,
        ...(Object.keys(httpHeaders).length > 0
          ? { http_headers: httpHeaders }
          : {}),
      },
    },
  };
}

const ROUTING_CONTEXT_CACHE_TTL_MS = 30_000;
const cachedRoutingContexts = new Map<
  string,
  {
    value: AiCreditsRoutingContext | null;
    degraded: boolean;
    expiresAt: number;
  }
>();
let routingContextGeneration = 0;

export function clearAiCreditsRoutingContextCache(): void {
  cachedRoutingContexts.clear();
  routingContextGeneration += 1;
}

subscribeCanopyCloudAccountChanges((): void => {
  clearAiCreditsRoutingContextCache();
});

export async function getAiCreditsRoutingContext(
  options: { owner?: WorkOwner; forceRefresh?: boolean } | boolean = {},
): Promise<AiCreditsRoutingContext | null> {
  return (await getAiCreditsRoutingContextWithStatus(options)).context;
}

export async function getAiCreditsRoutingContextWithStatus(
  options: { owner?: WorkOwner; forceRefresh?: boolean } | boolean = {},
): Promise<{ context: AiCreditsRoutingContext | null; degraded: boolean }> {
  const normalized =
    typeof options === 'boolean' ? { forceRefresh: options } : options;
  const forceRefresh = normalized.forceRefresh === true;
  const owner = normalized.owner;
  const cacheKey =
    owner?.kind === 'organization'
      ? `org:${owner.organizationId}`
      : owner?.kind === 'personal'
        ? 'personal'
        : 'missing';
  for (;;) {
    const now = Date.now();
    const cachedRoutingContext = cachedRoutingContexts.get(cacheKey);
    if (
      !forceRefresh &&
      cachedRoutingContext &&
      cachedRoutingContext.expiresAt > now
    ) {
      return { context: cachedRoutingContext.value, degraded: false };
    }

    const generation = routingContextGeneration;
    const context = await loadAiCreditsRoutingContext(owner);
    if (generation !== routingContextGeneration) {
      continue;
    }
    const degraded = context === null && isCanopyCloudAccountReadDegraded();
    if (degraded || context?.creditsEligible === false) {
      cachedRoutingContexts.delete(cacheKey);
    } else {
      cachedRoutingContexts.set(cacheKey, {
        value: context,
        degraded: false,
        expiresAt: now + ROUTING_CONTEXT_CACHE_TTL_MS,
      });
    }
    return { context, degraded };
  }
}

async function loadAiCreditsRoutingContext(
  owner?: WorkOwner,
): Promise<AiCreditsRoutingContext | null> {
  const account = await loadCanopyCloudAccount();
  if (!account) {
    return null;
  }
  const cskToken = account.apiKey.trim();
  if (!cskToken) {
    return null;
  }

  let cloudBaseUrl: string;
  try {
    cloudBaseUrl = getCanopyCloudBaseUrl();
  } catch {
    return null;
  }

  const availability = await loadNativeAiCreditsAvailability(owner);
  const accountIdentity =
    account.account?.id ??
    account.serverApiKeyId ??
    createHash('sha256').update(cskToken).digest('hex');
  return {
    cskToken,
    accountIdentity,
    email: account?.account?.email ?? null,
    creditsEligible: availability.personalEligible || availability.orgSpendable,
    creditsEligibilityKnown: availability.inconclusive !== true,
    cloudBaseUrl,
    guestPrincipal: isGuestAccount(account),
  };
}

export function prewarmAiCreditsAvailability(): void {
  void resolveNavigationWorkOwner()
    .then((owner) => getAiCreditsRoutingContext({ owner }))
    .catch(() => undefined);
}

const ROUTING_MODE_CACHE_TTL_MS = 10_000;
let cachedRoutingMode: {
  value: AiCreditsRoutingMode;
  expiresAt: number;
} | null = null;
let routingModeCacheGeneration = 0;
let routingModeRefreshInFlight = false;
const routingModeListeners = new Set<() => void>();

export function subscribeAiCreditsRoutingModeChanges(
  listener: () => void,
): () => void {
  routingModeListeners.add(listener);
  return () => {
    routingModeListeners.delete(listener);
  };
}

function notifyRoutingModeChanged(): void {
  for (const listener of Array.from(routingModeListeners)) {
    try {
      listener();
    } catch (error: unknown) {
      logMainProcessError('AI Credits routing mode listener failed', error);
    }
  }
}

export function setAiCreditsRoutingModeCache(mode: AiCreditsRoutingMode): void {
  const previousMode = cachedRoutingMode?.value ?? 'off';
  routingModeCacheGeneration += 1;
  cachedRoutingMode = {
    value: mode,
    expiresAt: Date.now() + ROUTING_MODE_CACHE_TTL_MS,
  };
  if (mode !== previousMode) notifyRoutingModeChanged();
}

registerAiCreditsRoutingModeCommitApplier(setAiCreditsRoutingModeCache);

export function clearAiCreditsRoutingModeCache(): void {
  const previousMode = cachedRoutingMode?.value ?? 'off';
  routingModeCacheGeneration += 1;
  cachedRoutingMode = null;
  if (previousMode !== 'off') notifyRoutingModeChanged();
}

function refreshRoutingModeInBackground(): void {
  if (routingModeRefreshInFlight) {
    return;
  }
  routingModeRefreshInFlight = true;
  const startedGeneration = routingModeCacheGeneration;
  void (async (): Promise<void> => {
    try {
      const preferences = await readPreferencesFile();
      if (routingModeCacheGeneration !== startedGeneration) return;
      setAiCreditsRoutingModeCache(preferences.aiCreditsRoutingMode ?? 'off');
    } catch {
    } finally {
      routingModeRefreshInFlight = false;
    }
  })();
}

export function prewarmAiCreditsRoutingMode(): void {
  refreshRoutingModeInBackground();
}

function getAiCreditsRoutingMode(): AiCreditsRoutingMode {
  const now = Date.now();
  if (cachedRoutingMode && cachedRoutingMode.expiresAt > now) {
    return cachedRoutingMode.value;
  }
  refreshRoutingModeInBackground();
  return cachedRoutingMode?.value ?? 'off';
}

export function signedOutRoutesToAiCredits(): boolean | null {
  if (!cachedRoutingMode) {
    refreshRoutingModeInBackground();
    return null;
  }
  return getAiCreditsRoutingMode() !== 'off';
}

async function readAiCreditsRoutingModeForDecision(): Promise<AiCreditsRoutingMode | null> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (cachedRoutingMode && cachedRoutingMode.expiresAt > Date.now()) {
      return cachedRoutingMode.value;
    }
    const startedGeneration = routingModeCacheGeneration;
    try {
      const preferences = await readPreferencesFile();
      const mode = preferences.aiCreditsRoutingMode ?? 'off';
      if (routingModeCacheGeneration !== startedGeneration) {
        if (cachedRoutingMode) return cachedRoutingMode.value;
        continue;
      }
      setAiCreditsRoutingModeCache(mode);
      return mode;
    } catch {
      return cachedRoutingMode?.value ?? null;
    }
  }
  return cachedRoutingMode?.value ?? null;
}

export function emitAiCreditsRoutingStatus(
  emit: (data: unknown) => void | Promise<void>,
  provider: AgentProviderType,
  active: boolean,
  accountProxyRouted = false,
): void | Promise<void> {
  const event: AiCreditsRoutingStatusEventData = {
    type: AI_CREDITS_ROUTING_STATUS_EVENT_TYPE,
    active,
    ...(accountProxyRouted ? { accountProxyRouted: true } : {}),
    provider,
  };
  return emit(event);
}

export function emitAiCreditsUsageLimitReached(
  emit: (data: unknown) => void | Promise<void>,
  provider: AgentProviderType,
  resetsAt?: number,
): void | Promise<void> {
  const event: AiCreditsUsageLimitEventData = {
    type: AI_CREDITS_USAGE_LIMIT_EVENT_TYPE,
    provider,
    ...(typeof resetsAt === 'number' && Number.isFinite(resetsAt)
      ? { resetsAt }
      : {}),
    detectedAt: Date.now(),
  };
  return emit(event);
}

export function emitAiCreditsNoBillingSource(
  emit: (data: unknown) => void | Promise<void>,
  provider: AgentProviderType,
): void | Promise<void> {
  const event: AiCreditsNoBillingSourceEventData = {
    type: AI_CREDITS_NO_BILLING_SOURCE_EVENT_TYPE,
    provider,
  };
  return emit(event);
}

export function isAiCreditsChosenOverAccountProxy(
  aiCreditsRouting: AiCreditsRoutingState | undefined,
  subscriptionBillingOverride?: boolean,
  routingMode = getAiCreditsRoutingMode(),
): boolean {
  return aiCreditsOutrankAccountProxy({
    chatChoseAiCredits: aiCreditsRouting?.active === true,
    routingMode,
    subscriptionBillingOverride,
  });
}

export function resolveAiCreditsRoutingActivation(
  storedAiCreditsRouting: AiCreditsRoutingState | undefined,
  provider: AgentProviderType,
  mode = getAiCreditsRoutingMode(),
  ignoresUsageLimit = false,
): { modelId?: string } | null {
  const aiCreditsRouting = effectiveTabAiCreditsRouting(
    storedAiCreditsRouting,
    billedProviderFor(provider),
  );
  if (aiCreditsRouting?.active) {
    return { modelId: aiCreditsRouting.modelId };
  }
  if (mode === 'on') {
    return {};
  }
  if (
    mode === 'on-quota' &&
    !ignoresUsageLimit &&
    isProviderQuotaReached(provider)
  ) {
    return {};
  }
  return null;
}

export interface AiCreditsRoutingAttempt {
  modelId?: string;
  reason: 'session-override' | 'mode' | 'no-native-auth';
}

export type AiCreditsRoutingDecision =
  | { kind: 'native' }
  | { kind: 'route'; attempt: AiCreditsRoutingAttempt }
  | { kind: 'no-billing-source' };

export function routingAttemptOf(
  decision: AiCreditsRoutingDecision,
): AiCreditsRoutingAttempt | null {
  return decision.kind === 'route' ? decision.attempt : null;
}

export async function resolveAiCreditsRoutingDecision(
  storedAiCreditsRouting: AiCreditsRoutingState | undefined,
  provider: AgentProviderType,
  isNativelyAuthenticated: () => Promise<boolean>,
  subscriptionBillingOverride?: boolean,
  routingMode?: AiCreditsRoutingMode,
  ignoresUsageLimit = false,
): Promise<AiCreditsRoutingDecision> {
  const isGatewayProvider = provider === 'claude' || provider === 'codex';
  if (subscriptionBillingOverride && isGatewayProvider) {
    return { kind: 'native' };
  }

  const aiCreditsRouting = effectiveTabAiCreditsRouting(
    storedAiCreditsRouting,
    billedProviderFor(provider),
  );
  if (aiCreditsRouting?.active) {
    return {
      kind: 'route',
      attempt: {
        ...(aiCreditsRouting.modelId !== undefined
          ? { modelId: aiCreditsRouting.modelId }
          : {}),
        reason: 'session-override',
      },
    };
  }

  const activation = resolveAiCreditsRoutingActivation(
    aiCreditsRouting,
    provider,
    routingMode,
    ignoresUsageLimit,
  );
  if (activation) {
    return {
      kind: 'route',
      attempt: {
        ...(activation.modelId !== undefined
          ? { modelId: activation.modelId }
          : {}),
        reason: 'mode',
      },
    };
  }

  if (!isGatewayProvider) {
    return { kind: 'native' };
  }

  if (await isNativelyAuthenticated()) {
    return { kind: 'native' };
  }
  const mode = routingMode ?? (await readAiCreditsRoutingModeForDecision());
  if (mode === null) {
    return { kind: 'native' };
  }
  if (mode !== 'off') {
    return { kind: 'route', attempt: { reason: 'no-native-auth' } };
  }
  return { kind: 'no-billing-source' };
}

export interface AiCreditsRoutingOverride {
  provider: 'claude' | 'codex';
  model: string;
  env: Record<string, string>;
  modelGatewayRouted?: boolean;
  accountProxyRouted?: boolean;
  accountProxyConnectionId?: string;
  accountProxyAccountKey?: string;
  codexConfig?: CodexConfig;
  payerIdentity?: string;
}

export interface ResolveAiCreditsRoutingOverrideOptions {
  requiredAccountProxyConnectionId?: string;
  checkpointProxyQuota?: boolean;
  ignoresUsageLimit?: boolean;
  signal?: AbortSignal;
  subscriptionBillingOverride?: boolean;
  allowNoNativeAuthFallback?: boolean;
  refuseNoBillingSource?: boolean;
  workspaceId?: string;
  worktreeId?: string;
  environmentRuntime?: 'agent' | 'pipeline';
  workOwner?: WorkOwner | null;
  executionContext?: string;
  accountProxyParentSessionId?: string;
  accountProxyChatSessionId?: string;
  onModeCreditsUnavailable?: () => void;
}

export async function resolveRoutingOverrideAttribution(
  options: ResolveAiCreditsRoutingOverrideOptions,
): Promise<AiCreditsAttribution> {
  const target = {
    ...(options.workspaceId ? { projectId: options.workspaceId } : {}),
    ...(options.worktreeId ? { worktreeId: options.worktreeId } : {}),
  };
  const hasBoundWorkOwner = Object.prototype.hasOwnProperty.call(
    options,
    'workOwner',
  );
  const [names, workOwner] = await Promise.all([
    options.workspaceId
      ? resolveAiCreditsAttribution(
          options.workspaceId,
          options.worktreeId ?? '',
        )
      : Promise.resolve<AiCreditsAttribution>({}),
    hasBoundWorkOwner
      ? Promise.resolve(options.workOwner ?? undefined)
      : options.environmentRuntime === 'pipeline'
        ? resolveBackgroundWorkOwner(target, options.executionContext)
        : resolveInvocationWorkOwner(target),
  ]);
  return { ...names, ...(workOwner ? { workOwner } : {}) };
}

export async function resolveOrgGatewayCredential(
  entry: GatewayModelEntry,
  owner: WorkOwner | undefined,
): Promise<{
  baseUrl: string;
  apiKey: string;
  credentialVersion: string;
}> {
  if (
    entry.origin !== 'org-gateway' ||
    !entry.organizationId ||
    !entry.baseUrl
  ) {
    throw new Error('The AI gateway route is incomplete.');
  }
  const account = await loadCanopyCloudAccount();
  const ownerOrganizationId =
    owner?.kind === 'personal'
      ? effectivePersonalModelGateway(
          account,
          await readLocalModelGatewayProjection(),
          await readModelGatewayDeviceOptOutsForRouting(account),
        ).personalModelGateway?.organizationId
      : owner?.kind === 'organization'
        ? owner.organizationId
        : undefined;
  if (
    ownerOrganizationId?.toLowerCase() !== entry.organizationId.toLowerCase()
  ) {
    throw new Error('This model belongs to another AI gateway.');
  }
  const leased = await leaseOrgGatewayToken(
    entry.organizationId,
    entry.baseUrl,
    entry.aiGatewayId,
  );
  if (!leased)
    throw new Error('Add your AI gateway key in Providers before sending.');
  return {
    baseUrl: entry.baseUrl,
    apiKey: leased.token,
    credentialVersion: leased.credentialVersion,
  };
}

const leasedGatewayKeys = createModelGatewayLeaseLedger(64);

async function leaseOrgGatewayToken(
  organizationId: string,
  baseUrl: string | undefined,
  gatewayId: string | undefined,
): Promise<{ token: string; credentialVersion: string } | null> {
  if (!organizationId || !baseUrl) return null;
  const leased = await leaseModelGatewayCredential(
    organizationId,
    baseUrl,
    gatewayId,
  );
  if (!leased) return null;
  return {
    token: leased.token,
    credentialVersion: leasedGatewayKeys.remember(leased),
  };
}

function orgGatewayBrokerCredential(
  organizationId: string,
  entry: Pick<GatewayModelEntry, 'baseUrl' | 'aiGatewayId'>,
): {
  resolveToken: () => Promise<{
    token: string;
    credentialVersion: string;
  } | null>;
  onCredentialRejected: (
    status: 401 | 403,
    credentialVersion?: string,
  ) => Promise<void>;
} {
  const gatewayId = entry.aiGatewayId;
  return {
    resolveToken: () =>
      leaseOrgGatewayToken(organizationId, entry.baseUrl, gatewayId),
    onCredentialRejected: (status, credentialVersion) =>
      markOrgGatewayCredentialRejected(
        organizationId,
        status,
        credentialVersion,
        undefined,
        gatewayId,
      ),
  };
}

export async function markOrgGatewayCredentialRejected(
  organizationId: string,
  status: 401 | 403,
  credentialVersion?: string,
  expectedAccountId?: string,
  gatewayId?: string,
): Promise<void> {
  if (status !== 401) return;
  let updated = false;
  let changedOrganizationId = organizationId;
  try {
    const rejection = leasedGatewayKeys.identityFor(
      organizationId,
      credentialVersion,
    );
    if (rejection) changedOrganizationId = rejection.organizationId;
    updated =
      rejection !== undefined &&
      (await rejectLeasedModelGatewayCredential(rejection, status));
  } catch {}
  if (!updated) return;
  const hooks = agentHostHooks();
  try {
    hooks.publishModelGatewayCredentialChanged(
      changedOrganizationId,
      gatewayId,
    );
  } catch {}
}

export async function resolveAiCreditsRoutingOverride(
  model: string | undefined,
  provider: ModelHarness,
  routingState?: AiCreditsRoutingState,
  routeSessionId?: string,
  options: ResolveAiCreditsRoutingOverrideOptions = {},
): Promise<AiCreditsRoutingOverride | null> {
  return resolveRoutingOverride(
    model,
    provider,
    routingState,
    routeSessionId,
    options,
  );
}

async function resolveRoutingOverride(
  requestedModel: string | undefined,
  provider: ModelHarness,
  routingState: AiCreditsRoutingState | undefined,
  routeSessionId: string | undefined,
  options: ResolveAiCreditsRoutingOverrideOptions,
  inspector?: RoutingInspector,
): Promise<AiCreditsRoutingOverride | null> {
  if (provider !== 'claude' && provider !== 'codex') {
    return null;
  }
  const inspect = inspector?.report;
  const managed = inspector?.managed === true;
  const attributionPromise = resolveRoutingOverrideAttribution(options);
  const attribution = await attributionPromise;
  const model =
    requestedModel === undefined
      ? undefined
      : resolveOwnerGatewayModelId(requestedModel, attribution.workOwner);
  const gatewayRequirement = await getModelGatewayRequirementForOwner(
    attribution.workOwner,
    'resolveAiCreditsRoutingOverride',
  );
  const gatewayEnforced = gatewayRequirement.kind !== 'unrestricted';
  if (
    inspect &&
    gatewayEnforced &&
    (!PIPELINE_GATEWAY_SURVIVAL ||
      resolveGatewayModelEntry(model)?.origin !== 'org-gateway')
  ) {
    inspect({ kind: 'app-dependent', reason: 'gateway' });
    return null;
  }
  let governed = false;
  let inspectedRoutingMode: AiCreditsRoutingMode | undefined;
  if (inspect || options.environmentRuntime === 'pipeline') {
    const preferences = await readPreferencesFileDetailed();
    if (preferences.authority === 'unreadable') {
      if (inspect) {
        inspect({ kind: 'app-dependent', reason: 'unknown' });
        return null;
      }
      inspectedRoutingMode = 'off';
    } else {
      inspectedRoutingMode =
        preferences.preferences.aiCreditsRoutingMode ?? 'off';
    }
  }
  if (inspect) {
    const mode = inspectedRoutingMode ?? 'off';
    if (mode === 'on-quota') {
      inspect({ kind: 'app-dependent', reason: 'ai-credits-on-quota' });
      return null;
    }
    if (mode === 'on' && !managed) {
      inspect({ kind: 'app-dependent', reason: 'ai-credits' });
      return null;
    }
    const policy = await readModelPolicyDecision(
      model ?? '__pipeline_native_admission__',
      attribution.workOwner,
      'pipeline-native-admission',
    );
    if (
      policy.degraded ||
      policy.blocked ||
      isStoredModelPolicyReadDegraded()
    ) {
      inspect({ kind: 'app-dependent', reason: 'policy' });
      return null;
    }
    const orgPolicy =
      attribution.workOwner?.kind === 'personal'
        ? await readOrgModelPolicyActivityForStoredAccount(
            attribution.workOwner,
          )
        : { active: true, degraded: false };
    if (orgPolicy.degraded) {
      inspect({ kind: 'app-dependent', reason: 'policy' });
      return null;
    }
    if (orgPolicy.active) {
      if (!managed || !attribution.workOwner) {
        inspect({ kind: 'app-dependent', reason: 'policy' });
        return null;
      }
      governed = true;
    }
    if (
      (gatewayEnforced && !PIPELINE_GATEWAY_SURVIVAL) ||
      isCanopyCloudAccountReadDegraded() ||
      !(await readLocalModelGatewayProjectionStatus()).ok
    ) {
      inspect({ kind: 'app-dependent', reason: 'gateway' });
      return null;
    }
  }
  if (isUnavailableModelSelection(model, provider)) {
    throw new Error(
      'This model is no longer available. Pick another model to continue.',
    );
  }
  if (
    provider === 'claude' &&
    (routeSessionId !== undefined ||
      options.accountProxyParentSessionId !== undefined)
  )
    await prepareAccountProxyChatRoutes('claude');
  const subscriptionBillingOverride =
    options.subscriptionBillingOverride === true ||
    (provider === 'claude' &&
      [routeSessionId, options.accountProxyParentSessionId].some(
        (key) =>
          key !== undefined && accountProxyChatUsesNativeSignIn('claude', key),
      ));
  const aiCreditsChosen = isAiCreditsChosenOverAccountProxy(
    effectiveTabAiCreditsRouting(routingState, provider),
    subscriptionBillingOverride,
    inspectedRoutingMode,
  );
  if (options.requiredAccountProxyConnectionId && aiCreditsChosen) {
    throw new Error(
      'The account proxy connection for this continuation is unavailable.',
    );
  }
  if (!aiCreditsChosen) {
    const proxyOptions = {
      harness: provider,
      requiredConnectionId: options.requiredAccountProxyConnectionId,
      signal: options.signal,
      checkpointQuota: options.checkpointProxyQuota,
      model,
      sessionId: routeSessionId ?? `ephemeral:${randomUUID()}`,
      ...(options.accountProxyParentSessionId
        ? { parentSessionId: options.accountProxyParentSessionId }
        : {}),
      ...(options.accountProxyChatSessionId
        ? { chatSessionId: options.accountProxyChatSessionId }
        : {}),
      resolveWorkOwner: (): Promise<WorkOwner | undefined> =>
        Promise.resolve(attribution.workOwner),
    };
    if (
      inspect &&
      (await previewAccountProxySessionRoute(proxyOptions, true))
    ) {
      inspect({ kind: 'app-dependent', reason: 'account-proxy' });
      return null;
    }
    const proxyRoute = inspect
      ? null
      : await resolveAccountProxySessionRoute(proxyOptions);
    if (proxyRoute) {
      return {
        provider,
        model:
          model ??
          (provider === 'claude' ? DEFAULT_CLAUDE_MODEL : DEFAULT_CODEX_MODEL),
        env: { ...proxyRoute.env },
        accountProxyRouted: true,
        accountProxyAccountKey: proxyRoute.accountKey,
        payerIdentity: proxyRoute.accountKey,
        accountProxyConnectionId: proxyRoute.accountKey.slice(
          'account-proxy:'.length,
        ),
        ...(proxyRoute.codexConfig
          ? { codexConfig: proxyRoute.codexConfig }
          : {}),
      };
    }
  }
  let nativeAuthPromise: Promise<boolean> | undefined;
  const checkNativeAuth = (): Promise<boolean> =>
    (nativeAuthPromise ??= isProviderNativelyAuthenticatedForRouting(
      provider,
      'ai-credits-routing',
    ));
  const decision = await resolveAiCreditsRoutingDecision(
    routingState,
    provider,
    checkNativeAuth,
    subscriptionBillingOverride,
    inspectedRoutingMode,
    options.ignoresUsageLimit,
  );
  const resolvedAttempt = routingAttemptOf(decision);
  const dropNoNativeAuth =
    resolvedAttempt?.reason === 'no-native-auth' &&
    !gatewayEnforced &&
    (options.allowNoNativeAuthFallback === false ||
      hasUserSuppliedProviderCredential(
        provider,
        options.workspaceId,
        options.environmentRuntime,
      ));
  const attempt = dropNoNativeAuth ? null : resolvedAttempt;
  const selectedModel =
    attempt?.modelId ??
    model ??
    (attempt
      ? provider === 'claude'
        ? DEFAULT_CLAUDE_MODEL
        : DEFAULT_CREDITS_CODEX_MODEL
      : undefined);
  const entry =
    resolveGatewayModelEntry(selectedModel) ??
    (attempt &&
    !gatewayEnforced &&
    selectedModel !== undefined &&
    resolveModelAlias(selectedModel) === DEFAULT_CODEX_MODEL &&
    !(await checkNativeAuth())
      ? resolveGatewayModelEntry(DEFAULT_CREDITS_CODEX_MODEL)
      : undefined);
  const routeCheck = await checkModelGatewayRoute(
    selectedModel,
    attribution.workOwner,
  );
  if (!routeCheck.ok) throw new Error(routeCheck.message);
  const gatewayOnly = entry?.gatewayOnly === true;
  const enforcedOrgRoute = gatewayEnforced && entry?.origin === 'org-gateway';
  if (inspect && PIPELINE_GATEWAY_SURVIVAL) {
    const gateway =
      entry?.origin === 'org-gateway' && (gatewayOnly || enforcedOrgRoute)
        ? await inspectGatewayRoute(entry, managed)
        : undefined;
    if (gateway === 'needs-account') {
      inspect({
        kind: 'app-dependent',
        reason: 'gateway',
        accountGateway: true,
      });
      return null;
    }
    if (gateway) {
      inspect(governed ? { ...gateway, governed } : gateway);
      return null;
    }
    if (gatewayEnforced || entry?.origin === 'org-gateway') {
      inspect({ kind: 'app-dependent', reason: 'gateway' });
      return null;
    }
  }
  if (inspect) {
    if (
      managed &&
      attempt?.reason === 'mode' &&
      entry &&
      !gatewayOnly &&
      !gatewayEnforced &&
      entry.origin !== 'org-gateway'
    ) {
      inspect(
        governed
          ? { kind: 'ai-credits', runtimeModel: entry.gatewayId, governed }
          : { kind: 'ai-credits', runtimeModel: entry.gatewayId },
      );
      return null;
    }
    if (
      governed &&
      !attempt &&
      !gatewayOnly &&
      entry?.origin !== 'org-gateway'
    ) {
      inspect({ kind: 'native', governed });
      return null;
    }
    inspect(
      attempt ||
        gatewayOnly ||
        enforcedOrgRoute ||
        entry?.origin === 'org-gateway'
        ? {
            kind: 'app-dependent',
            reason:
              gatewayOnly || enforcedOrgRoute || entry?.origin === 'org-gateway'
                ? 'gateway'
                : 'ai-credits',
          }
        : { kind: 'native' },
    );
    return null;
  }
  if (!attempt && !gatewayOnly && !enforcedOrgRoute) {
    if (
      options.refuseNoBillingSource === true &&
      decision.kind === 'no-billing-source' &&
      !hasUserSuppliedProviderCredential(
        provider,
        options.workspaceId,
        options.environmentRuntime,
      )
    ) {
      throw new HelperNoBillingSourceError(provider);
    }
    return null;
  }
  const modeCreditsUnavailable = (): null => {
    if (attempt?.reason === 'mode') options.onModeCreditsUnavailable?.();
    return null;
  };
  if (!entry) {
    return modeCreditsUnavailable();
  }
  if (entry.origin === 'org-gateway') {
    const credential = await resolveOrgGatewayCredential(
      entry,
      attribution.workOwner,
    );
    const requestBaseUrl = getMockLlmOrigin() ?? credential.baseUrl;
    const payerIdentity = `gateway:${JSON.stringify([
      entry.organizationId ?? null,
      entry.aiGatewayId ?? null,
      requestBaseUrl,
    ])}`;
    if (provider === 'claude') {
      return {
        provider,
        model: entry.gatewayId,
        modelGatewayRouted: true,
        payerIdentity,
        env: await buildBrokeredOrgGatewayClaudeEnv(
          entry,
          routeSessionId ?? `ephemeral:${randomUUID()}`,
          requestBaseUrl,
          attribution,
        ),
      };
    }
    const route = await getCodexGatewayProxyService().registerRoute({
      sessionId: routeSessionId ?? `ephemeral:${randomUUID()}`,
      upstreamUrl: buildOrgGatewayCodexBaseUrl(requestBaseUrl),
      allowedPaths: CODEX_BROKER_ALLOWED_PATHS,
      ...orgGatewayBrokerCredential(entry.organizationId ?? '', entry),
      stripCacheControl: entry.promptCachePassthrough === false,
      ...orgGatewayInferenceAdapterOption(entry),
    });
    return {
      provider,
      model: entry.gatewayId,
      modelGatewayRouted: true,
      payerIdentity,
      env: {},
      codexConfig: buildCodexProxyConfigObject(
        entry,
        route.baseUrl,
        attribution,
      ),
    };
  }
  const context = await getAiCreditsRoutingContext({
    owner: attribution.workOwner,
  });
  if (!context || !context.creditsEligible) {
    if (gatewayOnly) {
      const message = buildAiCreditsRequiredError(BRAND.displayName);
      if (context !== null && context.creditsEligibilityKnown)
        throw new PipelineCreditsRefusalError(message, {
          billing_owner: attribution.workOwner
            ? serializeWorkspaceContext(attribution.workOwner)
            : '',
        });
      throw new Error(message);
    }
    return modeCreditsUnavailable();
  }
  const payerIdentity = `credits:${context.accountIdentity}`;
  if (provider === 'claude') {
    if (routeSessionId) {
      const route = await getCodexGatewayProxyService().registerRoute({
        sessionId: routeSessionId,
        upstreamUrl: buildProxyBaseUrl(context.cloudBaseUrl, 'claude'),
        allowedPaths: CLAUDE_BROKER_ALLOWED_PATHS,
        allowedQueries: CLAUDE_BROKER_ALLOWED_QUERIES,
        resolveToken: async () => {
          const refreshed = await getAiCreditsRoutingContext({
            owner: attribution.workOwner,
            forceRefresh: true,
          });
          return refreshed?.accountIdentity === context.accountIdentity
            ? refreshed.cskToken
            : null;
        },
        forwardHeaders: [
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
        ],
      });
      return {
        provider,
        model: entry.gatewayId,
        payerIdentity,
        env: buildClaudeProxyEnvForBaseUrl(
          entry,
          LOOPBACK_BROKER_AUTH_TOKEN,
          route.baseUrl,
          attribution,
          { guestPrincipal: context.guestPrincipal },
        ),
      };
    }
    return {
      provider,
      model: entry.gatewayId,
      env: buildClaudeProxyEnv(
        entry,
        context.cskToken,
        context.cloudBaseUrl,
        attribution,
        { guestPrincipal: context.guestPrincipal },
      ),
    };
  }
  const route = await getCodexGatewayProxyService().registerRoute({
    sessionId: routeSessionId ?? `ephemeral:${randomUUID()}`,
    upstreamUrl: buildProxyBaseUrl(context.cloudBaseUrl, 'codex'),
    allowedPaths: CODEX_BROKER_ALLOWED_PATHS,
    resolveToken: async () => {
      const refreshed = await getAiCreditsRoutingContext({
        owner: attribution.workOwner,
        forceRefresh: true,
      });
      return refreshed?.accountIdentity === context.accountIdentity
        ? refreshed.cskToken
        : null;
    },
  });
  return {
    provider,
    model: entry.gatewayId,
    payerIdentity,
    env: {},
    codexConfig: buildCodexProxyConfigObject(entry, route.baseUrl, attribution),
  };
}
