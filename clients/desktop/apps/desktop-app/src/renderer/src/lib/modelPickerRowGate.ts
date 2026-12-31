import { isNativeOpenCodeSelection } from '@canopy/desktop-shared/lib/chat-model-selection';
import type {
  AgentProviderType,
  ChatModel,
  ModelHarness,
} from '@canopy/desktop-shared/types';
import {
  isGatewayOnlyModel,
  isGatewayRoutableModel,
  isOrgGatewayRoute,
  resolveGatewayModelEntry,
} from '@canopy/execution-engine/lib/gateway-model-availability';
import {
  canSwitchProviderInPlace,
  DEFAULT_OLLAMA_HARNESS,
  getExecutionHarnessForModel,
  hasGatewayModelRoutes,
  isAgentModel,
  resolveRuntimeModel,
} from '@canopy/desktop-shared/types';
import { isModelBlocked } from '@canopy/desktop-shared/lib/model-policy';
import {
  isGuestAllowedModelId,
  type ModelLibraryAccess,
} from '@canopy/protocol/models';
import { describeLockedProviderReason } from '@/lib/chatProviderLock';
import { isContinuableHarnessPair } from '@canopy/desktop-shared/lib/chat-continuation';
import { connectProviderLabel } from '@canopy/ui-shared';
import { brandText } from '@/lib/brand';
import { getProviderLabel } from '@/lib/providerLabels';
import type { BillingFramework } from '@/lib/chatBillingFramework';
import type { ProviderModelAvailability } from '@/hooks/useProviderAvailability';
import { resolveModelLibraryLock } from '@/lib/modelLibraryAccess';
import { personalGatewayRouteFor } from '@/stores/chat/defaults';

export type LockedProviderBehavior =
  | 'disabled'
  | 'continue'
  | 'continue-new-chat';

export type ModelRecovery =
  | {
      readonly kind: 'needs-billing-source';
      readonly provider: 'claude' | 'codex';
    }
  | { readonly kind: 'needs-credits' }
  | {
      readonly kind: 'needs-account';
      readonly access?: 'needs_sign_in' | 'needs_sign_in_then_purchase';
    }
  | { readonly kind: 'needs-purchase' }
  | {
      readonly kind: 'needs-new-chat';
      readonly lockedProvider: AgentProviderType;
      readonly lockedHarness?: ModelHarness;
    };

export type ModelRowHardDisabledCause =
  | 'org-policy'
  | 'org-gateway'
  | 'stale-agent'
  | 'locked-provider'
  | 'no-credits'
  | 'no-billing-source';

export type ModelRowGate =
  | { readonly kind: 'available' }
  | { readonly kind: 'recoverable'; readonly recovery: ModelRecovery }
  | {
      readonly kind: 'hidden';
      readonly cause: 'not-billable-to-credits' | 'org-gateway-only';
    }
  | {
      readonly kind: 'hard-disabled';
      readonly cause: ModelRowHardDisabledCause;
      readonly reason: string;
    };

export type VisibleModelRowGate = Exclude<ModelRowGate, { kind: 'hidden' }>;

export interface ModelRowGateInput {
  readonly selectedHarness?: ModelHarness;
  readonly model: ChatModel;
  readonly provider: AgentProviderType;
  readonly currentModel: ChatModel | undefined;
  readonly gatingEnabled: boolean;
  readonly availability: ProviderModelAvailability | undefined;
  readonly billingValue: BillingFramework | undefined;
  readonly requireCredits?: boolean;
  readonly lockedProvider: AgentProviderType | undefined;
  readonly lockedProviderBehavior: LockedProviderBehavior;
  readonly lockedProviderReason: string | undefined;
  readonly lockedHarness: ModelHarness | undefined;
  readonly leftoverHarness?: ModelHarness;
  readonly executionHarnessExplicitlyChosen?: boolean;
  readonly canStartNewChat: boolean;
  readonly modelPolicy: ReadonlySet<string>;
  readonly staleAgent: boolean;
  readonly modelGatewayEnforced?: boolean;
  readonly organizationName?: string;
  readonly personalOwner?: boolean;
  readonly isGuest?: boolean;
  readonly libraryAccess?: ModelLibraryAccess;
}

export function pickerRowHarness(
  provider: AgentProviderType,
  lockedHarness: ModelHarness | undefined,
  leftoverHarness: ModelHarness | undefined,
): ModelHarness | undefined {
  return provider === 'codex'
    ? lockedHarness
    : (leftoverHarness ?? lockedHarness);
}

function isSwitchablePair(
  lockedProvider: AgentProviderType,
  rowProvider: AgentProviderType,
): boolean {
  return (
    canSwitchProviderInPlace(lockedProvider, rowProvider) ||
    isContinuableHarnessPair(lockedProvider, rowProvider)
  );
}

function resolveLockedRowReason(
  lockedProvider: AgentProviderType,
  rowProvider: AgentProviderType,
  lockedProviderReason: string | undefined,
): string {
  return lockedProviderReason !== undefined &&
    isSwitchablePair(lockedProvider, rowProvider)
    ? lockedProviderReason
    : describeLockedProviderReason(lockedProvider, rowProvider);
}

export function isGuestAllowedSelection(model: ChatModel | undefined): boolean {
  if (model === undefined) return false;
  const baseModel = isAgentModel(model) ? resolveRuntimeModel(model) : model;
  if (isGuestAllowedModelId(baseModel)) return true;
  return isGuestAllowedModelId(resolveGatewayModelEntry(baseModel)?.gatewayId);
}

export function resolveModelRowGate(input: ModelRowGateInput): ModelRowGate {
  const {
    model,
    provider,
    currentModel,
    gatingEnabled,
    availability,
    billingValue,
    requireCredits,
    lockedProvider,
    lockedProviderBehavior,
    lockedProviderReason,
    lockedHarness: savedLock,
    leftoverHarness,
    executionHarnessExplicitlyChosen,
    canStartNewChat,
    modelPolicy,
    staleAgent,
    modelGatewayEnforced,
    organizationName,
    personalOwner,
    isGuest,
    libraryAccess,
  } = input;
  const lockedHarness = pickerRowHarness(provider, savedLock, leftoverHarness);
  const organizationGatewayRoute = isOrgGatewayRoute(model);

  const libraryLock = resolveModelLibraryLock(isGuest === true, libraryAccess);
  const libraryRecovery: ModelRecovery | undefined =
    libraryLock !== undefined &&
    gatingEnabled &&
    (model !== currentModel || requireCredits === true) &&
    !isGuestAllowedSelection(model)
      ? libraryLock === 'needs_purchase'
        ? { kind: 'needs-purchase' }
        : { kind: 'needs-account', access: libraryLock }
      : undefined;

  if (isModelBlocked(model, modelPolicy)) {
    return {
      kind: 'hard-disabled',
      cause: 'org-policy',
      reason: organizationName
        ? `Blocked by ${organizationName}’s model policy.`
        : 'Blocked by your organization’s model policy.',
    };
  }

  if (modelGatewayEnforced === true && !organizationGatewayRoute) {
    return model === currentModel || !hasGatewayModelRoutes()
      ? {
          kind: 'hard-disabled',
          cause: 'org-gateway',
          reason: personalOwner
            ? 'You chose to use only your AI gateway. Pick one of its models, or add its key in Providers.'
            : organizationName
              ? `${organizationName} requires its configured AI gateway.`
              : 'Your organization requires its configured AI gateway.',
        }
      : { kind: 'hidden', cause: 'org-gateway-only' };
  }

  if (staleAgent) {
    return {
      kind: 'hard-disabled',
      cause: 'stale-agent',
      reason: "This model preset's base model is unavailable.",
    };
  }

  const notBillableToCredits =
    billingValue === 'ai-credits' &&
    provider !== 'ollama' &&
    provider !== 'cursor' &&
    provider !== 'copilot' &&
    provider !== 'antigravity' &&
    provider !== 'opencode' &&
    hasGatewayModelRoutes() &&
    !isGatewayRoutableModel(model);
  if (notBillableToCredits && model !== currentModel) {
    return { kind: 'hidden', cause: 'not-billable-to-credits' };
  }

  const rowHarness: ModelHarness =
    input.selectedHarness ??
    (model === currentModel && executionHarnessExplicitlyChosen === true
      ? lockedHarness
      : undefined) ??
    getExecutionHarnessForModel(model) ??
    (provider === 'ollama'
      ? DEFAULT_OLLAMA_HARNESS
      : provider === 'codex'
        ? 'codex'
        : 'claude');
  const effectiveLockedHarness: ModelHarness | undefined =
    lockedProvider === 'ollama' &&
    lockedHarness === 'claude' &&
    executionHarnessExplicitlyChosen !== true
      ? DEFAULT_OLLAMA_HARNESS
      : lockedHarness;
  const harnessMismatch =
    effectiveLockedHarness !== undefined
      ? effectiveLockedHarness !== rowHarness
      : lockedProvider !== undefined && lockedProvider !== provider;
  const lockedOtherProvider: AgentProviderType | undefined = harnessMismatch
    ? (lockedProvider ?? lockedHarness)
    : undefined;
  if (
    (effectiveLockedHarness === 'opencode' || lockedProvider === 'opencode') &&
    rowHarness === 'opencode' &&
    isNativeOpenCodeSelection(currentModel) !== isNativeOpenCodeSelection(model)
  ) {
    return {
      kind: 'hard-disabled',
      cause: 'locked-provider',
      reason: 'Start a new chat to change the OpenCode billing selection.',
    };
  }
  if (
    lockedOtherProvider !== undefined &&
    ((rowHarness === 'opencode' && !isNativeOpenCodeSelection(model)) ||
      (lockedOtherProvider === 'opencode' &&
        !isNativeOpenCodeSelection(currentModel)))
  ) {
    return {
      kind: 'hard-disabled',
      cause: 'locked-provider',
      reason: 'Start a new chat to change its execution harness.',
    };
  }
  if (lockedOtherProvider !== undefined) {
    const continuablePair = isSwitchablePair(lockedOtherProvider, provider);
    const continuable =
      (lockedProviderBehavior === 'continue' && continuablePair) ||
      (lockedProviderBehavior === 'continue-new-chat' &&
        isContinuableHarnessPair(lockedOtherProvider, provider));
    if (!continuable) {
      if (!continuablePair && canStartNewChat && gatingEnabled) {
        return {
          kind: 'recoverable',
          recovery: {
            kind: 'needs-new-chat',
            lockedProvider: lockedOtherProvider,
            ...(effectiveLockedHarness
              ? { lockedHarness: effectiveLockedHarness }
              : {}),
          },
        };
      }
      return {
        kind: 'hard-disabled',
        cause: 'locked-provider',
        reason: resolveLockedRowReason(
          lockedOtherProvider,
          provider,
          lockedProviderReason,
        ),
      };
    }
  }

  const nativeAuth = availability ? availability.nativeAuth : true;
  const loading = availability ? availability.loading : false;
  const creditsEligible = availability ? availability.creditsEligible : false;
  const isOllama = provider === 'ollama';

  if (organizationGatewayRoute) {
    return { kind: 'available' };
  }

  if (isGatewayOnlyModel(model) || requireCredits) {
    if (libraryRecovery !== undefined) {
      return { kind: 'recoverable', recovery: libraryRecovery };
    }
    const gatewayLoading = availability
      ? (availability.creditsLoading ?? loading)
      : loading;
    const gatewayOnlyEnabled =
      gatewayLoading || (creditsEligible && isGatewayRoutableModel(model));
    if (gatewayOnlyEnabled) {
      return { kind: 'available' };
    }
    return gatingEnabled
      ? { kind: 'recoverable', recovery: { kind: 'needs-credits' } }
      : {
          kind: 'hard-disabled',
          cause: 'no-credits',
          reason: `Only available with AI Credits. Connect your ${brandText.appName} account to use this model.`,
        };
  }

  const needsCreditsRoute =
    !isOllama && !nativeAuth && !loading && isGatewayRoutableModel(model);
  const creditRouted = needsCreditsRoute && creditsEligible;
  if (
    (creditRouted || (isGuest === true && needsCreditsRoute)) &&
    libraryRecovery !== undefined
  ) {
    return { kind: 'recoverable', recovery: libraryRecovery };
  }
  const availabilityDisabled = !(
    isOllama ||
    nativeAuth ||
    loading ||
    creditRouted
  );
  if (availabilityDisabled) {
    if (
      (provider === 'claude' || provider === 'codex') &&
      !isAgentModel(model) &&
      personalGatewayRouteFor(model, { allowVariantFallback: false }) !==
        undefined
    ) {
      return { kind: 'available' };
    }
    if (gatingEnabled && (provider === 'claude' || provider === 'codex')) {
      return {
        kind: 'recoverable',
        recovery: { kind: 'needs-billing-source', provider },
      };
    }
    return {
      kind: 'hard-disabled',
      cause: 'no-billing-source',
      reason: `${connectProviderLabel(getProviderLabel(provider))} or choose another provider to use these models.`,
    };
  }

  return { kind: 'available' };
}
