import {
  buildNoBillingSourceError,
  buildSignedOutNoBillingSourceError,
  hasHydratedGatewayCatalog,
  type AgentProviderType,
  type AiCreditsRoutingMode,
  type AiCreditsRoutingState,
  type ChatBillingFramework,
  type ChatModel,
} from '@canopy/desktop-shared/types';
import {
  isGatewayOnlyModel,
  isGatewayRoutableModel,
  resolveGatewayModelEntry,
} from '@canopy/execution-engine/lib/gateway-model-availability';
import type { CoreChatTurnBillingSource } from '@canopy/protocol/canopy-core';
import type { ProviderModelAvailability } from '@/hooks/useProviderAvailability';
import { getProviderLabel } from '@/lib/providerLabels';

export type BillingFramework = ChatBillingFramework;

export interface ResolveChatBillingInput {
  model: ChatModel | undefined;
  provider: AgentProviderType | undefined;
  availability: ProviderModelAvailability | undefined;
  aiCreditsRoutingActive: boolean;
  subscriptionBillingOverride: boolean;
  routingActiveForChat: boolean;
  modelGatewayEnforced?: boolean;
  aiCreditsRoutingMode?: AiCreditsRoutingMode | null;
  accountProxyRoutes?: boolean | null;
  usesClaudeLogin?: boolean | null;
}

export interface ChatBillingResolution {
  framework: BillingFramework | null;
  source: CoreChatTurnBillingSource;
  toggleVisible: boolean;
  toggleDisabled: boolean;
  lockedReason?: string;
  lockKind?:
    | 'gateway-only-model'
    | 'no-native-login'
    | 'no-billing-source'
    | 'model-not-routable'
    | 'no-credits';
  aiCreditsBannerVisible: boolean;
}

export type CreditsModelRoutability = 'routable' | 'not-routable' | 'unknown';

export function resolveCreditsModelRoutability(
  model: ChatModel | undefined,
): CreditsModelRoutability {
  if (!model || !hasHydratedGatewayCatalog()) {
    return 'unknown';
  }
  return isGatewayRoutableModel(model) ? 'routable' : 'not-routable';
}

const HIDDEN: ChatBillingResolution = {
  framework: null,
  source: 'pending',
  toggleVisible: false,
  toggleDisabled: false,
  aiCreditsBannerVisible: false,
};

const GATEWAY: ChatBillingResolution = { ...HIDDEN, source: 'model_gateway' };

const creditsAreIneligible = (
  availability: ProviderModelAvailability,
): boolean =>
  !availability.creditsEligible &&
  (availability.creditsLoading ?? availability.loading) !== true &&
  availability.creditsInconclusive !== true;

const signedOutForSure = (availability: ProviderModelAvailability): boolean =>
  availability.nativeAuth === false &&
  !(availability.nativeAuthInconclusive ?? availability.loading);

const creditsAreRead = (availability: ProviderModelAvailability): boolean =>
  availability.creditsEligible || creditsAreIneligible(availability);

export function hasConfirmedPayer(
  { source, lockKind }: ChatBillingResolution,
  availability: ProviderModelAvailability | undefined,
  accountProxyRoutes: boolean | null = false,
): boolean {
  if (lockKind === 'no-billing-source') return false;
  if (
    availability?.nativeAuth === true &&
    !(availability.nativeAuthInconclusive ?? availability.loading)
  )
    return true;
  if (source === 'pending') return false;
  return source !== 'subscription' || accountProxyRoutes === true;
}

export function shownPayer(
  { framework }: Pick<ChatBillingResolution, 'framework'>,
  provider: AgentProviderType | undefined,
): {
  readonly framework: BillingFramework;
  readonly current: 'credits' | 'claude' | 'codex' | 'antigravity' | null;
} {
  return {
    framework: framework ?? 'subscription',
    current:
      framework === 'ai-credits'
        ? 'credits'
        : provider === 'claude' ||
            provider === 'codex' ||
            provider === 'antigravity'
          ? provider
          : null,
  };
}

function resolveBillingSource(
  input: ResolveChatBillingInput,
  framework: BillingFramework | null,
): CoreChatTurnBillingSource {
  const {
    availability,
    aiCreditsRoutingMode: mode,
    accountProxyRoutes = false,
    usesClaudeLogin = false,
  } = input;
  if (framework === null || !availability) return 'pending';
  if (isGatewayOnlyModel(input.model))
    return framework === 'ai-credits' ? 'ai_credits' : 'pending';
  if (accountProxyRoutes === null) return 'pending';
  if (accountProxyRoutes && usesClaudeLogin === null) return 'pending';
  if (accountProxyRoutes && usesClaudeLogin) return 'subscription';
  const chose = input.aiCreditsRoutingActive;
  const declined = input.subscriptionBillingOverride;
  if (!declined && chose)
    return framework === 'ai-credits' ? 'ai_credits' : 'pending';
  if (!declined) {
    if (mode === null || mode === undefined) return 'pending';
    if (mode === 'on') {
      const routable = resolveCreditsModelRoutability(input.model);
      if (creditsAreIneligible(availability) || routable === 'not-routable')
        return framework === 'subscription' ? 'subscription' : 'pending';
      return framework === 'ai-credits' && availability.creditsEligible
        ? 'ai_credits'
        : 'pending';
    }
  }
  if (accountProxyRoutes)
    return framework === 'ai-credits' && !creditsAreRead(availability)
      ? 'pending'
      : 'account_proxy';
  if (framework !== 'ai-credits') return 'subscription';
  return !declined &&
    mode === 'on-quota' &&
    availability.creditsEligible &&
    signedOutForSure(availability)
    ? 'ai_credits'
    : 'pending';
}

export function resolveChatBillingFramework(
  input: ResolveChatBillingInput,
): ChatBillingResolution {
  const {
    model,
    provider,
    availability,
    aiCreditsRoutingActive,
    modelGatewayEnforced = false,
    aiCreditsRoutingMode,
    accountProxyRoutes = false,
    usesClaudeLogin = false,
  } = input;
  const subscriptionBillingOverride =
    input.subscriptionBillingOverride ||
    (accountProxyRoutes === true && usesClaudeLogin === true);

  if (modelGatewayEnforced) {
    return GATEWAY;
  }

  if (!model || (provider !== 'claude' && provider !== 'codex')) {
    return HIDDEN;
  }
  if (resolveGatewayModelEntry(model)?.origin === 'org-gateway') {
    return GATEWAY;
  }
  if (!availability) {
    return HIDDEN;
  }
  const routingActiveForChat =
    input.routingActiveForChat &&
    !(
      creditsAreRead(availability) &&
      availability.nativeAuth &&
      (aiCreditsRoutingMode === 'off' || accountProxyRoutes === true)
    ) &&
    !(
      aiCreditsRoutingMode === 'on' &&
      creditsAreIneligible(availability) &&
      !isGatewayOnlyModel(model)
    );
  const modeRoutesCredits =
    aiCreditsRoutingMode === 'on' && availability.creditsEligible;

  const withBannerVisibility = (
    resolution: Omit<
      ChatBillingResolution,
      'aiCreditsBannerVisible' | 'source'
    >,
  ): ChatBillingResolution => ({
    ...resolution,
    source: resolveBillingSource(input, resolution.framework),
    aiCreditsBannerVisible:
      resolution.framework === 'ai-credits' &&
      (availability.nativeAuth || !isGatewayOnlyModel(model)),
  });

  const nativeAuthInconclusive =
    availability.nativeAuthInconclusive ?? availability.loading;
  const signedOutConfirmed = signedOutForSure(availability);

  const creditsSettledIneligible = creditsAreIneligible(availability);
  if (
    signedOutConfirmed &&
    !subscriptionBillingOverride &&
    !isGatewayOnlyModel(model) &&
    creditsSettledIneligible
  ) {
    return withBannerVisibility({
      framework: null,
      toggleVisible: true,
      toggleDisabled: true,
      lockKind: 'no-billing-source',
      lockedReason: buildNoBillingSourceError(getProviderLabel(provider)),
    });
  }

  const routedCreditsChoice =
    (!subscriptionBillingOverride || isGatewayOnlyModel(model)) &&
    (aiCreditsRoutingActive || routingActiveForChat);
  const creditsAvailable =
    isGatewayRoutableModel(model) &&
    (availability.creditsEligible || routedCreditsChoice);
  const subscriptionAvailable =
    !isGatewayOnlyModel(model) &&
    !(signedOutConfirmed && creditsAvailable && !subscriptionBillingOverride);

  if (!creditsAvailable && !subscriptionAvailable) {
    return HIDDEN;
  }

  if (creditsAvailable && !subscriptionAvailable) {
    if (isGatewayOnlyModel(model)) {
      return withBannerVisibility({
        framework: 'ai-credits',
        toggleVisible: true,
        toggleDisabled: true,
        lockKind: 'gateway-only-model',
        lockedReason: 'This model is only available with AI Credits',
      });
    }
    if (aiCreditsRoutingMode === 'off' && !routedCreditsChoice) {
      return withBannerVisibility({
        framework: null,
        toggleVisible: true,
        toggleDisabled: true,
        lockKind: 'no-billing-source',
        lockedReason: buildSignedOutNoBillingSourceError(
          getProviderLabel(provider),
        ),
      });
    }
    return withBannerVisibility({
      framework: 'ai-credits',
      toggleVisible: true,
      toggleDisabled: true,
      lockKind: 'no-native-login',
      lockedReason: `You're not signed in to ${getProviderLabel(provider)}, so this chat bills to your AI Credits. Log in to bill your subscription.`,
    });
  }

  if (subscriptionAvailable && !creditsAvailable) {
    const notRoutable = !isGatewayRoutableModel(model);
    return withBannerVisibility({
      framework: 'subscription',
      toggleVisible: true,
      toggleDisabled: true,
      lockKind: notRoutable ? 'model-not-routable' : 'no-credits',
      lockedReason: notRoutable
        ? "This model can't bill to AI Credits"
        : availability.nativeAuth
          ? 'No AI Credits available, so this chat bills to your subscription'
          : 'No AI Credits available. This chat will try your subscription.',
    });
  }

  const framework: BillingFramework = subscriptionBillingOverride
    ? 'subscription'
    : aiCreditsRoutingActive
      ? 'ai-credits'
      : routingActiveForChat || modeRoutesCredits
        ? 'ai-credits'
        : availability.nativeAuth || nativeAuthInconclusive
          ? 'subscription'
          : 'ai-credits';

  return withBannerVisibility({
    framework,
    toggleVisible: true,
    toggleDisabled: false,
  });
}

export type AiCreditsDuration =
  | { kind: 'until-switch'; session: boolean }
  | { kind: 'until-reset'; resetsAt: number }
  | { kind: 'unstated' };

export interface ResolveAiCreditsDurationInput {
  framework: BillingFramework | null;
  routingInEffect: boolean;
  routingScope: AiCreditsRoutingState['scope'] | undefined;
  routingResetsAt: number | undefined;
  aiCreditsRoutingMode: AiCreditsRoutingMode | null | undefined;
}

export function resolveAiCreditsDuration(
  input: ResolveAiCreditsDurationInput,
): AiCreditsDuration | undefined {
  if (input.framework !== 'ai-credits') return undefined;
  if (input.routingInEffect && input.routingScope === 'persistent') {
    return { kind: 'until-switch', session: false };
  }
  if (input.routingInEffect && input.routingScope === 'session') {
    const resetsAt = input.routingResetsAt;
    return resetsAt !== undefined && Number.isFinite(resetsAt) && resetsAt > 0
      ? { kind: 'until-reset', resetsAt }
      : { kind: 'until-switch', session: true };
  }
  if (input.aiCreditsRoutingMode === 'on') {
    return { kind: 'until-switch', session: false };
  }
  return { kind: 'unstated' };
}
