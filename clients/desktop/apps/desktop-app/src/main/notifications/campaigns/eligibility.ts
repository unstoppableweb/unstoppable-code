import type {
  ActivationJourneyPersistedState,
  CampaignSuppressionReason,
} from '@canopy/desktop-shared/types';
import {
  resolveDueAt,
  resolvePromotionalCapLiftsAt,
  type CampaignDefinition,
} from './campaign-config';

export interface CampaignEvaluationContext {
  state: ActivationJourneyPersistedState;
  nowMs: number;
  campaignFlagEnabled: boolean;
  osNotificationsEnabled: boolean;
  activationCategoryEnabled: boolean;
  skipWhenFocused: boolean;
  appFocused: boolean;
  inQuietHours: boolean;
  hasActivated: () => Promise<boolean>;
  isEligible: () => Promise<boolean>;
}

export type CampaignDecision =
  | { send: true }
  | { send: false; reason: CampaignSuppressionReason };

function suppress(reason: CampaignSuppressionReason): CampaignDecision {
  return { send: false, reason };
}

async function safePredicate(
  predicate: () => Promise<boolean>,
): Promise<boolean | null> {
  try {
    return await predicate();
  } catch {
    return null;
  }
}

export async function evaluateCampaign(
  definition: CampaignDefinition,
  context: CampaignEvaluationContext,
): Promise<CampaignDecision> {
  if (!context.campaignFlagEnabled) return suppress('campaign-disabled');

  const record = context.state.campaigns[definition.id];
  if (record?.sentAt !== undefined) return suppress('already-sent');
  if (record?.suppressedReason === 'delivery-failed') {
    return suppress('delivery-failed');
  }

  if (context.state.holdout === true) return suppress('holdout');

  const dueAt = resolveDueAt(definition, context.state);
  if (dueAt === null) return suppress('no-anchor');
  if (context.nowMs < dueAt) return suppress('not-yet-due');

  const capLiftsAt = resolvePromotionalCapLiftsAt(context.state);
  if (capLiftsAt !== null && context.nowMs < capLiftsAt) {
    return suppress('frequency-capped');
  }

  if (!context.osNotificationsEnabled) {
    return suppress('notifications-disabled');
  }
  if (!context.activationCategoryEnabled) return suppress('category-disabled');

  if (context.skipWhenFocused && context.appFocused) {
    return suppress('app-focused');
  }

  if (context.inQuietHours) return suppress('quiet-hours');

  const activated = await safePredicate(context.hasActivated);
  if (activated === null) return suppress('probe-failed');
  if (activated) return suppress('already-activated');

  const eligible = await safePredicate(context.isEligible);
  if (eligible === null) return suppress('probe-failed');
  if (!eligible) return suppress('not-eligible');

  if (context.nowMs > dueAt + definition.maxLatenessMs) {
    return suppress('expired');
  }

  return { send: true };
}
