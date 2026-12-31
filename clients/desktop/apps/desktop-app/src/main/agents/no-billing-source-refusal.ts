import {
  AI_GATEWAY_MODELS,
  getExecutionHarnessForModel,
  getProviderForModel,
  isAgentModel,
  type AgentProviderType,
  type ChatModel,
} from '@canopy/desktop-shared/types';
import {
  isOrgGatewayRouteUsableByOwner,
  listPersonalGatewayDefaultModels,
  pickPersonalGatewayHelperModel,
} from '@canopy/desktop-shared/lib/org-model-gateway';
import { personalGatewayEquivalentModel } from '@canopy/desktop-shared/lib/default-model-lane';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import {
  isGatewayOnlyModel,
  resolveGatewayModelEntry,
} from '@canopy/execution-engine/lib/gateway-model-availability';
import { accountProxySettingsSignature } from '../account-proxy/service';
import {
  getCurrentModelGatewayIndex,
  getCurrentModelGatewayRequirementForOwner,
} from '../lib/model-gateway-state';
import {
  isProviderNativelyAuthenticatedForRouting,
  peekProviderNativeAuthAvailability,
} from '../auth/provider-auth-state';
import {
  getAiCreditsRoutingContextWithStatus,
  hasUserSuppliedProviderCredential,
  resolveAiCreditsRoutingActivation,
  signedOutRoutesToAiCredits,
} from './ai-credits-routing';
import { resolveAiCreditsScopeOwner } from './work-owner';
import {
  billedProviderFor,
  effectiveTabAiCreditsRouting,
} from './effective-ai-credits-routing';
import type { AgentSessionOptions } from '@canopy/core-runtime/node/agent/session';

export function peekSignedOutBillingRoute(
  providerType: 'claude' | 'codex',
): 'native' | 'routes' | 'no-billing-source' {
  if (peekProviderNativeAuthAvailability()[providerType] !== false) {
    return 'native';
  }
  const routes = signedOutRoutesToAiCredits();
  if (routes === null) return 'native';
  return routes ? 'routes' : 'no-billing-source';
}

export function isNoBillingSourceRefusalCached(
  opts: Pick<
    AgentSessionOptions,
    'model' | 'aiCreditsRouting' | 'subscriptionBillingOverride'
  > & {
    projectId?: string;
  },
  providerType: AgentProviderType,
): boolean {
  if (providerType !== 'claude' && providerType !== 'codex') return false;
  if (peekSignedOutBillingRoute(providerType) !== 'no-billing-source') {
    return false;
  }
  if (
    isGatewayOnlyModel(opts.model) ||
    resolveGatewayModelEntry(opts.model)?.origin === 'org-gateway'
  ) {
    return false;
  }
  if (
    getCurrentModelGatewayRequirementForOwner(undefined).kind !==
      'unrestricted' ||
    getCurrentModelGatewayRequirementForOwner({ kind: 'personal' }).kind !==
      'unrestricted'
  ) {
    return false;
  }
  if (opts.subscriptionBillingOverride) return false;
  const aiCreditsRouting = effectiveTabAiCreditsRouting(
    opts.aiCreditsRouting,
    billedProviderFor(providerType),
  );
  if (aiCreditsRouting?.active) return false;
  if (resolveAiCreditsRoutingActivation(aiCreditsRouting, providerType)) {
    return false;
  }
  if (accountProxySettingsSignature(providerType) !== '') return false;
  return !hasUserSuppliedProviderCredential(providerType, opts.projectId);
}

function signedOutBuiltInProvider(
  model: ChatModel,
  projectId: string | undefined,
): 'claude' | 'codex' | undefined {
  if (
    isGatewayOnlyModel(model) ||
    resolveGatewayModelEntry(model)?.origin === 'org-gateway'
  ) {
    return undefined;
  }
  const provider = getProviderForModel(model);
  if (provider !== 'claude' && provider !== 'codex') return undefined;
  return providerSignedOut(provider, projectId) ? provider : undefined;
}

function providerSignedOut(
  provider: 'claude' | 'codex',
  projectId: string | undefined,
): boolean {
  return (
    peekProviderNativeAuthAvailability()[provider] === false &&
    accountProxySettingsSignature(provider) === '' &&
    !hasUserSuppliedProviderCredential(provider, projectId)
  );
}

function personalGatewayCandidates(
  owner: WorkOwner | undefined,
): readonly ChatModel[] {
  if (
    getCurrentModelGatewayRequirementForOwner(owner).kind !== 'unrestricted'
  ) {
    return [];
  }
  const index = getCurrentModelGatewayIndex();
  return listPersonalGatewayDefaultModels(index, AI_GATEWAY_MODELS).filter(
    (candidate) =>
      isOrgGatewayRouteUsableByOwner(
        candidate,
        owner,
        index.personalOrganizationId,
      ),
  );
}

export function hasPersonalGatewayModels(): boolean {
  return (
    listPersonalGatewayDefaultModels(
      getCurrentModelGatewayIndex(),
      AI_GATEWAY_MODELS,
    ).length > 0
  );
}

function personalGatewayHelperModel(
  model: ChatModel,
  owner: WorkOwner | undefined,
): ChatModel | undefined {
  return pickPersonalGatewayHelperModel(
    model,
    personalGatewayCandidates(owner),
  );
}

export async function resolvePersonalGatewayRoute(
  model: ChatModel,
  input: {
    owner: WorkOwner | undefined;
    projectId?: string;
    match: 'same-model' | 'closest';
    probe?: boolean;
  },
): Promise<ChatModel | undefined> {
  if (
    isGatewayOnlyModel(model) ||
    resolveGatewayModelEntry(model)?.origin === 'org-gateway'
  ) {
    return undefined;
  }
  const candidates = personalGatewayCandidates(input.owner);
  if (candidates.length === 0) return undefined;
  if (input.probe) {
    const provider = getProviderForModel(model);
    if (provider === 'claude' || provider === 'codex') {
      await isProviderNativelyAuthenticatedForRouting(
        provider,
        'personal-gateway-route',
      );
    }
  }
  if (!signedOutBuiltInProvider(model, input.projectId)) return undefined;
  if (signedOutRoutesToAiCredits() !== false) {
    const credits = await getAiCreditsRoutingContextWithStatus({
      owner: input.owner,
    });
    const context = credits.context;
    if (context?.creditsEligibilityKnown === true && context.creditsEligible) {
      return undefined;
    }
    const creditsConfirmedUnavailable =
      context === null
        ? !credits.degraded
        : context.creditsEligibilityKnown && !context.creditsEligible;
    if (
      !creditsConfirmedUnavailable &&
      !(
        providerSignedOut('claude', input.projectId) &&
        providerSignedOut('codex', input.projectId)
      )
    ) {
      return undefined;
    }
  }
  return input.match === 'same-model'
    ? personalGatewayEquivalentModel(
        model,
        { models: candidates },
        { allowVariantFallback: false },
      )
    : pickPersonalGatewayHelperModel(model, candidates);
}

const CREDIT_CHECK_LIMIT_MS = 3_000;
const CHOSEN_CREDITS_CHECK_LIMIT_MS = 10_000;

export interface CreditHeldPress {
  readonly model: ChatModel;
  readonly auto: boolean;
  readonly credits: 'chosen' | 'running' | undefined;
}

export async function creditRefusalOf(
  press: CreditHeldPress,
  chat: { projectId: string; worktreeId: string; chatId: string },
): Promise<'missing' | 'unknown' | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'unknown'>((resolve) => {
    timer = setTimeout(
      resolve,
      press.credits === 'chosen'
        ? CHOSEN_CREDITS_CHECK_LIMIT_MS
        : CREDIT_CHECK_LIMIT_MS,
      'unknown',
    );
  });
  const found = await Promise.race([
    readCreditRefusal(press, chat).catch(() => 'unknown' as const),
    late,
  ]);
  clearTimeout(timer);
  return found === 'unknown' && press.credits !== 'chosen' ? undefined : found;
}

async function readCreditRefusal(
  { model, auto, credits }: CreditHeldPress,
  chat: { projectId: string; worktreeId: string; chatId: string },
): Promise<'missing' | 'unknown' | undefined> {
  if (
    !credits &&
    (isAgentModel(model) ||
      resolveGatewayModelEntry(model)?.origin === 'org-gateway')
  )
    return undefined;
  const { projectId } = chat;
  const owner = await resolveAiCreditsScopeOwner(
    { kind: 'work', ...chat },
    { askOnce: true },
  );
  if (!credits && !isGatewayOnlyModel(model)) {
    const provider = getProviderForModel(model);
    if (provider !== 'claude' && provider !== 'codex') return undefined;
    for (const payer of auto ? (['claude', 'codex'] as const) : [provider]) {
      await isProviderNativelyAuthenticatedForRouting(
        payer,
        'credit-held-press',
      );
      if (!providerSignedOut(payer, projectId)) return undefined;
    }
  }
  if (
    credits !== 'chosen' &&
    !isAgentModel(model) &&
    (await resolvePersonalGatewayRoute(model, {
      owner,
      projectId,
      match: auto ? 'closest' : 'same-model',
      probe: credits === 'running',
    }))
  )
    return undefined;
  const { context, degraded } = await getAiCreditsRoutingContextWithStatus({
    owner,
    forceRefresh: true,
  });
  if (context === null) return degraded ? 'unknown' : 'missing';
  if (!context.creditsEligibilityKnown) return 'unknown';
  return context.creditsEligible ? undefined : 'missing';
}

export async function resolvePersonalGatewaySendRoute(
  model: ChatModel | undefined,
  input: { owner: () => Promise<WorkOwner | undefined>; projectId: string },
): Promise<
  | {
      model: ChatModel;
      providerType: AgentProviderType | undefined;
      executionHarness: ReturnType<typeof getExecutionHarnessForModel>;
    }
  | undefined
> {
  if (!model || isAgentModel(model) || !hasPersonalGatewayModels()) {
    return undefined;
  }
  const gatewayModel = await resolvePersonalGatewayRoute(model, {
    owner: await input.owner(),
    projectId: input.projectId,
    match: 'same-model',
    probe: true,
  });
  if (!gatewayModel || gatewayModel === model) return undefined;
  return {
    model: gatewayModel,
    providerType: getProviderForModel(gatewayModel),
    executionHarness: getExecutionHarnessForModel(gatewayModel),
  };
}

export async function resolveHelperModelForPersonalGateway(
  model: ChatModel | undefined,
  owner: WorkOwner | undefined,
  projectId?: string,
): Promise<ChatModel | undefined> {
  if (!model) return model;
  return (
    (await resolvePersonalGatewayRoute(model, {
      owner,
      ...(projectId !== undefined ? { projectId } : {}),
      match: 'closest',
    })) ?? model
  );
}

export function isHelperNoBillingSourceRefusalCached(
  opts: Parameters<typeof isNoBillingSourceRefusalCached>[0],
  providerType: AgentProviderType,
): boolean {
  if (!isNoBillingSourceRefusalCached(opts, providerType)) return false;
  return !(
    opts.model !== undefined &&
    signedOutBuiltInProvider(opts.model, opts.projectId) !== undefined &&
    (personalGatewayHelperModel(opts.model, undefined) ??
      personalGatewayHelperModel(opts.model, { kind: 'personal' })) !==
      undefined
  );
}
