import type {
  AgentProviderType,
  ChatModel,
} from '@canopy/desktop-shared/types';
import {
  isGatewayOnlyModel,
  isOrgGatewayRoute,
} from '@canopy/execution-engine/lib/gateway-model-availability';
import { isHostedCreditsRoute } from '@canopy/desktop-shared/lib/default-model-lane';
import {
  resolveModelPickerRowCue,
  type ModelPickerRowCue,
  type ModelPickerRowFact,
} from '@canopy/ui-shared';
import type { BillingFramework } from '@/lib/chatBillingFramework';
import { getProviderLabel } from '@/lib/providerLabels';
import type { LockedModelLibraryAccess } from '@/lib/modelLibraryAccess';
import {
  isGuestAllowedSelection,
  type VisibleModelRowGate,
} from '@/lib/modelPickerRowGate';
import type { ProviderModelAvailability } from '@/hooks/useProviderAvailability';

export interface DesktopModelRowCueInput {
  readonly model: ChatModel;
  readonly provider: AgentProviderType;
  readonly agent: boolean;
  readonly gate: VisibleModelRowGate;
  readonly viewerLock: LockedModelLibraryAccess | undefined;
  readonly availability: ProviderModelAvailability | undefined;
  readonly billingValue: BillingFramework | undefined;
  readonly requireCredits: boolean;
}

export type DesktopModelRowCue =
  | ModelPickerRowCue
  | {
      readonly kind: 'library-lock';
      readonly access: LockedModelLibraryAccess;
    };

function fact(value: boolean): ModelPickerRowFact {
  return value ? 'yes' : 'no';
}

export function resolveDesktopModelRowCue(
  input: DesktopModelRowCueInput,
): DesktopModelRowCue | undefined {
  const {
    model,
    provider,
    agent,
    gate,
    viewerLock,
    availability,
    billingValue,
    requireCredits,
  } = input;
  if (agent || availability === undefined || viewerLock === undefined)
    return undefined;
  if (isOrgGatewayRoute(model)) return undefined;
  const creditsOnly = isGatewayOnlyModel(model) || requireCredits;
  if (!creditsOnly && provider !== 'claude' && provider !== 'codex')
    return undefined;

  const creditsSettled =
    !(availability.creditsLoading ?? availability.loading) &&
    availability.creditsInconclusive !== true;
  const routeSettled = creditsOnly
    ? creditsSettled
    : !availability.loading && creditsSettled;
  const routable = isHostedCreditsRoute(model);
  const nativeRoute =
    !creditsOnly && billingValue !== 'ai-credits' && availability.nativeAuth;
  const creditsRoute: ModelPickerRowFact = !routeSettled
    ? 'unknown'
    : fact(!nativeRoute && routable);
  const creditsSufficient: ModelPickerRowFact = creditsSettled
    ? fact(availability.creditsEligible)
    : 'unknown';
  const admitted = isGuestAllowedSelection(model);

  if (
    gate.kind === 'recoverable' &&
    gate.recovery.kind === 'needs-billing-source' &&
    creditsRoute === 'yes' &&
    !admitted
  )
    return { kind: 'library-lock', access: viewerLock };

  const usableNow: ModelPickerRowFact = !routeSettled
    ? 'unknown'
    : fact(
        gate.kind === 'available' &&
          (nativeRoute ||
            (creditsRoute === 'yes' &&
              creditsSufficient === 'yes' &&
              admitted)),
      );
  const providerSignInLabel =
    gate.kind === 'recoverable' && gate.recovery.kind === 'needs-billing-source'
      ? getProviderLabel(gate.recovery.provider)
      : undefined;

  return resolveModelPickerRowCue({
    rowKind: 'model',
    viewerAccess: viewerLock,
    hardDisabled: gate.kind === 'hard-disabled',
    libraryLocked:
      gate.kind === 'recoverable' &&
      (gate.recovery.kind === 'needs-account' ||
        gate.recovery.kind === 'needs-purchase'),
    usableNow,
    creditsRoute,
    creditsSufficient,
    providerSignInLabel,
  });
}
